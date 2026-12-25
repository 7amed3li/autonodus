import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHealer } from "../src/index.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serve(healer, handler) {
  const server = http.createServer((req, res) => {
    healer.tracerMiddleware(req, res, () =>
      healer.healerMiddleware(req, res, () => handler(req, res)));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(server)));
}
const get = (server, path = "/") =>
  fetch(`http://127.0.0.1:${server.address().port}${path}`);

const depFailSnapshot = {
  memoryPressure: 0.2, eventLoopUtilization: 0.1, eventLoopDelayP95Ms: 5,
  dependencySamples: 50, dependencyErrorRate: 1,
  dependencyRecentSamples: 30, dependencyRecentErrorRate: 1,
  dependencyRecentSlowRate: 0, crashesInWindow: 0
};
const memorySnapshot = {
  memoryPressure: 0.9, eventLoopUtilization: 0.1, eventLoopDelayP95Ms: 5,
  dependencySamples: 0, dependencyErrorRate: 0,
  dependencyRecentSamples: 0, dependencyRecentErrorRate: 0,
  dependencyRecentSlowRate: 0, crashesInWindow: 0
};
const healthySnapshot = {
  memoryPressure: 0.2, eventLoopUtilization: 0.1, eventLoopDelayP95Ms: 5,
  dependencySamples: 50, dependencyErrorRate: 0,
  dependencyRecentSamples: 30, dependencyRecentErrorRate: 0,
  dependencyRecentSlowRate: 0, crashesInWindow: 0
};

function assertUntouched(h) {
  assert.equal(h.controlPlane.state, "CLOSED");
  assert.equal(h.controlPlane.mode, "NORMAL_MODE");
  assert.equal(h.controlPlane.isProbeLocked, false);
  for (const e of h.decisionLog.all()) {
    assert.notEqual(e.outcome, "applied",
      `shadow entry must never be applied: ${JSON.stringify(e)}`);
    if (e.outcome === "shadow") {
      assert.equal(e.applied, false);
      assert.equal(e.shadowMode, true);
      assert.equal(e.wouldApply, e.command);
    }
  }
}

test("shadow: dependency failure logs would-be cache-only, applies nothing, traffic untouched", async () => {
  const h = createHealer({ strategy: "rules", shadowMode: true,
    enableMonitor: false, handleProcessErrors: false });
  assert.equal(h.shadowMode, true);
  let cacheOnlySeen = false;
  const server = await serve(h, (req, res) => {
    if (req.autonodus?.cacheOnly) cacheOnlySeen = true;
    res.statusCode = 200; res.end("ok");
  });
  const cmd = await h.decide(depFailSnapshot, "manual");
  assert.equal(cmd, "USE_CACHE_ONLY"); // would-be decision is reported
  assertUntouched(h);
  const shadow = h.shadowDecisions();
  assert.equal(shadow.length, 1);
  assert.equal(shadow[0].wouldApply, "USE_CACHE_ONLY");
  for (let i = 0; i < 5; i++) assert.equal((await get(server)).status, 200);
  assert.equal(cacheOnlySeen, false);
  server.close(); h.dispose();
});

test("shadow: memory breaker decision never opens the circuit or 503s", async () => {
  const h = createHealer({ strategy: "rules", shadowMode: true,
    enableMonitor: false, handleProcessErrors: false, throttleRps: 1 });
  const server = await serve(h, (_req, res) => { res.statusCode = 200; res.end("ok"); });
  assert.equal(await h.decide(memorySnapshot, "manual"),
    "ACTIVATE_CIRCUIT_BREAKER");
  assertUntouched(h);
  // No 503 (breaker) and no 429 (throttle) however many requests arrive.
  for (let i = 0; i < 10; i++) assert.equal((await get(server)).status, 200);
  server.close(); h.dispose();
});

test("shadow: middleware passes through even if control plane is mutated externally", async () => {
  const h = createHealer({ strategy: "rules", shadowMode: true,
    enableMonitor: false, handleProcessErrors: false, throttleRps: 1,
    recoveryTimeout: 60_000 });
  let cacheOnlySeen = false;
  const server = await serve(h, (req, res) => {
    if (req.autonodus?.cacheOnly) cacheOnlySeen = true;
    res.statusCode = 200; res.end("ok");
  });
  // External mutation is not autonodus acting; shadow middleware must
  // still not enforce any of it.
  h.controlPlane.applyCommand("USE_CACHE_ONLY");
  assert.equal((await get(server)).status, 200);
  assert.equal(cacheOnlySeen, false);
  h.controlPlane.applyCommand("ACTIVATE_THROTTLE");
  for (let i = 0; i < 5; i++) assert.equal((await get(server)).status, 200);
  h.controlPlane.applyCommand("ACTIVATE_CIRCUIT_BREAKER");
  assert.equal((await get(server)).status, 200);
  // And a shadow NORMAL decision must not close the externally opened
  // circuit either: shadow changes nothing in any direction.
  assert.equal(await h.decide(healthySnapshot, "manual"), "NORMAL_MODE");
  assert.equal(h.controlPlane.state, "OPEN");
  server.close(); h.dispose();
});

test("shadow: monitor signal + immediate local protection log only", async () => {
  const h = createHealer({ strategy: "rules", shadowMode: true,
    enableMonitor: false, handleProcessErrors: false,
    monitorCooldownMs: 0 });
  // Drive the monitor callback path directly with a memory crossing.
  const fired = h.monitor.tick({ ...memorySnapshot, memoryPressure: 0.82 });
  assert.equal(fired, "memory");
  await sleep(20); // runDecision is async
  assertUntouched(h);
  const sources = h.shadowDecisions().map((e) => e.source);
  assert.ok(sources.includes("local-immediate"),
    `expected local-immediate shadow entry, got ${sources}`);
  assert.ok(h.shadowDecisions().every((e) => e.wouldApply === "ACTIVATE_THROTTLE"));
  h.dispose();
});

test("shadow: crash-loop shield logs would-be mitigation and never exits", async () => {
  const h = createHealer({ strategy: "rules", shadowMode: true,
    enableMonitor: false, handleProcessErrors: false,
    exitOnCrashLoop: true, crashLoopThreshold: 2,
    // Tiny budget so the real snapshot reads as memory pressure and the
    // shield has a corroborated mitigation to (not) apply.
    memoryBudgetMB: 1, warnOnDefaultMemoryBudget: false });
  await h.handleCrash(new Error("boom"), "UncaughtException");
  await h.handleCrash(new Error("boom"), "UncaughtException");
  // Reaching this line proves no process.exit happened.
  assertUntouched(h);
  const shield = h.shadowDecisions().filter((e) => e.source === "shield");
  assert.ok(shield.length >= 1, "shield decision must be logged as shadow");
  assert.equal(shield[0].wouldApply, "ACTIVATE_CIRCUIT_BREAKER");
  h.dispose();
});

test("shadow: hybrid model decision is logged, never applied", async () => {
  let consults = 0;
  const h = createHealer({ strategy: "hybrid", shadowMode: true,
    enableMonitor: false, handleProcessErrors: false,
    consult: async () => {
      consults++;
      return { command: "USE_CACHE_ONLY", usage: null, latencyMs: 1, invalid: false };
    },
    geminiApiKey: "shadow-test-no-real-key" });
  // Ambiguous but corroborated signal (dependency errors above the
  // cache bar, below the clear-signal bar) so hybrid consults and
  // governance lets the model's cache-only stand as would-be.
  const ambiguous = { ...depFailSnapshot, dependencyErrorRate: 0.55,
    dependencyRecentErrorRate: 0.55 };
  const cmd = await h.decide(ambiguous, "manual");
  assert.equal(consults, 1);
  assert.equal(cmd, "USE_CACHE_ONLY");
  assertUntouched(h);
  assert.equal(h.shadowDecisions()[0].wouldApply, "USE_CACHE_ONLY");
  h.dispose();
});

test("shadow: internal probe never runs, even if circuit half-opens externally", async () => {
  let probes = 0;
  const h = createHealer({ strategy: "rules", shadowMode: true,
    enableMonitor: false, handleProcessErrors: false,
    recoveryTimeout: 30,
    probeCheck: async () => { probes++; return true; } });
  h.controlPlane.applyCommand("ACTIVATE_CIRCUIT_BREAKER");
  await sleep(60); // HALF_OPEN: active mode would run probeCheck here
  assert.equal(h.controlPlane.state, "HALF_OPEN");
  assert.equal(probes, 0);
  assert.equal(h.controlPlane.isProbeLocked, false);
  h.dispose();
});

test("shadow off by default: same decision applies (regression guard)", async () => {
  const h = createHealer({ strategy: "rules",
    enableMonitor: false, handleProcessErrors: false });
  assert.equal(h.shadowMode, false);
  assert.equal(await h.decide(depFailSnapshot, "manual"), "USE_CACHE_ONLY");
  assert.equal(h.controlPlane.mode, "USE_CACHE_ONLY");
  assert.equal(h.shadowDecisions().length, 0);
  assert.ok(h.decisionLog.all().some((e) => e.outcome === "applied"));
  h.dispose();
});
