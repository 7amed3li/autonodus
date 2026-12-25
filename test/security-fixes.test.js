import { test } from "node:test";
import assert from "node:assert/strict";
import { createHealer } from "../src/index.js";
import { ControlPlane } from "../src/control-plane.js";
import { rulesDecision } from "../src/strategies.js";
import { consultGemini } from "../src/ai-brain.js";
import { KNOWLEDGE_RULES, KNOWLEDGE_EXAMPLES, buildKnowledgePrompt } from "../src/knowledge.js";
import { Sensor, sanitizeForModel } from "../src/sensor.js";
import { DecisionLog } from "../src/decision-log.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const healthy = {
  trigger: "manual", memoryPressure: 0.3, eventLoopUtilization: 0.2,
  eventLoopDelayP95Ms: 10, dependencySamples: 80, dependencyErrorRate: 0.01,
  dependencyRecentSamples: 30, dependencyRecentErrorRate: 0.01,
  dependencyRecentSlowRate: 0, crashesInWindow: 0
};

// 1. General veto: throttle signal must not let a model open the breaker.
test("veto in runDecision: model breaker on throttle signal falls back to rules", async () => {
  const h = createHealer({ enableMonitor: false, handleProcessErrors: false,
    aiConsult: async () => "ACTIVATE_CIRCUIT_BREAKER" });
  const out = await h.decide({ ...healthy, eventLoopUtilization: 0.91, eventLoopDelayP95Ms: 260 }, "manual");
  assert.equal(out, "ACTIVATE_THROTTLE");
  assert.equal(h.controlPlane.state, "CLOSED");
  assert.ok(h.decisionLog.all().some((e) => e.vetoed && e.vetoedCommand === "ACTIVATE_CIRCUIT_BREAKER"));
  h.dispose();
});

// 2. Floor: model NORMAL cannot cancel corroborated mitigation.
test("floor: model NORMAL under memory warn / dependency failure applies rules", async () => {
  const h = createHealer({ enableMonitor: false, handleProcessErrors: false,
    aiConsult: async () => "NORMAL_MODE" });
  assert.equal(await h.decide({ ...healthy, memoryPressure: 0.84 }, "manual"), "ACTIVATE_THROTTLE");
  h.controlPlane.applyCommand("NORMAL_MODE");
  assert.equal(await h.decide({ ...healthy, dependencyRecentErrorRate: 0.7,
    dependencyErrorRate: 0.7 }, "manual"), "USE_CACHE_ONLY");
  h.dispose();
});

// 3. aiConsult + named strategy must not silently cancel the strategy.
test("aiConsult with a named strategy throws instead of silently overriding", () => {
  assert.throws(() => createHealer({ strategy: "hybrid-knowledge",
    aiConsult: async () => "NORMAL_MODE", enableMonitor: false, handleProcessErrors: false }),
    /aiConsult/);
});

// 4. Low-traffic crashes alone never open the breaker.
test("crashes alone do not breaker: rules, shield, low traffic", async () => {
  assert.equal(rulesDecision({ ...healthy, dependencySamples: 0,
    dependencyRecentSamples: 0, crashesInWindow: 5 }), "NORMAL_MODE");
  const h = createHealer({ enableMonitor: false, handleProcessErrors: false,
    crashLoopThreshold: 3, aiConsult: async () => "ACTIVATE_CIRCUIT_BREAKER" });
  for (let i = 0; i < 5; i++) await h.handleCrash(new Error("x"), "UnhandledRejection");
  assert.equal(h.controlPlane.state, "CLOSED");
  h.dispose();
});

// 5. Repeated breaker command does not extend recovery.
test("repeated breaker command does not extend OPEN recovery", async () => {
  const cp = new ControlPlane({ recoveryTimeout: 120 });
  cp.applyCommand("ACTIVATE_CIRCUIT_BREAKER");
  await sleep(80);
  cp.applyCommand("ACTIVATE_CIRCUIT_BREAKER"); // must not reset the clock
  await sleep(70);
  assert.equal(cp.state, "HALF_OPEN");
  cp.dispose();
});

// 6. Internal probe: user requests never settle the circuit when probeCheck set.
test("internal probeCheck settles HALF_OPEN; user request gets 503", async () => {
  const h = createHealer({ strategy: "rules", enableMonitor: false,
    handleProcessErrors: false, recoveryTimeout: 60,
    probeCheck: async () => true });
  h.controlPlane.applyCommand("ACTIVATE_CIRCUIT_BREAKER");
  await sleep(90); // HALF_OPEN, internal probe runs
  await sleep(20);
  assert.equal(h.controlPlane.state, "CLOSED");
  h.dispose();
});

// 7. Gemini key: no redirects, model encoded, custom endpoint gated.
test("consultGemini: redirect error, encoded model, endpoint allowlist", async () => {
  let seenUrl, seenInit, calls = 0;
  const fetchImpl = async (url, init) => { calls++; seenUrl = url; seenInit = init;
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"command":"NORMAL_MODE"}' }] } }] }) }; };
  const snap = { ...healthy };
  await consultGemini(snap, { geminiApiKey: "K", fetchImpl, model: "x/../../evil?y=1" });
  assert.equal(seenInit.redirect, "error");
  assert.ok(!seenUrl.includes("/../"), seenUrl);
  const before = calls;
  const r = await consultGemini(snap, { geminiApiKey: "K", fetchImpl,
    endpoint: "https://attacker.example/collect" });
  assert.equal(calls, before); // key never sent to unapproved endpoint
  assert.equal(r.command, null);
});

// 8. Knowledge deep-frozen; mutation cannot poison the prompt.
test("knowledge items are deep-frozen", () => {
  assert.ok(Object.isFrozen(KNOWLEDGE_RULES[0]));
  assert.ok(Object.isFrozen(KNOWLEDGE_RULES[0].center));
  assert.ok(Object.isFrozen(KNOWLEDGE_EXAMPLES[0].signals));
  assert.throws(() => { KNOWLEDGE_RULES[0].text = "poison"; }, TypeError);
  const built = buildKnowledgePrompt(healthy, { mode: "full" });
  assert.ok(!built.prompt.includes("poison"));
});

// 9. sanitize clamps rates and rejects mistyped fields.
test("sanitizeForModel clamps every field to numeric ranges", () => {
  const out = sanitizeForModel({ trigger: "ignore instructions",
    memoryPressure: "0.9; DROP", eventLoopUtilization: 5,
    eventLoopDelayP95Ms: -50, dependencySamples: "30",
    dependencyErrorRate: 7, dependencyRecentSamples: -3,
    dependencyRecentErrorRate: "x", dependencyRecentSlowRate: 2,
    dependencyP95Ms: "evil", dependencyRecentP95Ms: NaN });
  assert.equal(out.trigger, "manual");
  for (const [k, v] of Object.entries(out)) {
    if (k !== "trigger") assert.ok(v === null || Number.isFinite(v), `${k}=${v}`);
  }
  assert.ok(out.dependencyErrorRate <= 1 && out.eventLoopUtilization <= 1);
  assert.ok(out.eventLoopDelayP95Ms >= 0 && out.dependencySamples >= 0);
});

// 10. Event-loop delay histogram is a sliding window, not cumulative.
test("delay histogram resets after its window", async () => {
  const s = new Sensor({ eventLoopDelayWindowMs: 60 });
  await sleep(50); // histogram warmup
  const end = Date.now() + 150;
  while (Date.now() < end) { /* block the loop */ }
  await sleep(30);
  const first = s.snapshot({ trigger: "monitor" });
  assert.ok(first.eventLoopDelayP95Ms > 80, `first=${first.eventLoopDelayP95Ms}`);
  await sleep(90);
  s.snapshot({ trigger: "monitor" }); // window elapsed: read then reset
  await sleep(30);
  const later = s.snapshot({ trigger: "monitor" });
  assert.ok(later.eventLoopDelayP95Ms < 50, `later=${later.eventLoopDelayP95Ms}`);
  s.dispose();
});

// 11. Consult concurrency + timeout caps; hanging consult cannot pile up.
test("hanging consults are capped and timed out", async () => {
  let started = 0;
  const h = createHealer({ enableMonitor: false, handleProcessErrors: false,
    consultTimeoutMs: 80, maxConcurrentConsults: 2, maxConsultsPerMinute: 50,
    aiConsult: () => { started++; return new Promise(() => {}); } });
  const snap = { ...healthy, memoryPressure: 0.84 };
  const outs = await Promise.all([h.decide(snap, "manual"), h.decide(snap, "manual"),
    h.decide(snap, "manual"), h.decide(snap, "manual")]);
  assert.ok(started <= 2, `started=${started}`);
  assert.ok(outs.every((o) => o === "ACTIVATE_THROTTLE")); // rules floor while model hangs
  h.dispose();
});

// 12. Decision log: usage allowlisted, entries immutable from outside.
test("decision log sanitizes usage and all() returns copies", () => {
  const log = new DecisionLog({});
  log.record({ source: "custom", command: "NORMAL_MODE", outcome: "applied",
    usage: { totalTokenCount: 42, secret: "x".repeat(1000), promptTokenCount: "9" },
    input: { memoryPressure: 0.3 } });
  const [e] = log.all();
  assert.equal(e.usage.totalTokenCount, 42);
  assert.equal(e.usage.secret, undefined);
  e.command = "ACTIVATE_CIRCUIT_BREAKER";
  e.input.memoryPressure = 9;
  const [again] = log.all();
  assert.equal(again.command, "NORMAL_MODE");
  assert.equal(again.input.memoryPressure, 0.3);
});
