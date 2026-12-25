/**
 * Offline held-out decision-quality evaluation on the REAL local model
 * (Qwen2.5-1.5B via benchmark/model-server.py). Snapshots are generated
 * with a fixed seed, values distinct from knowledge construction
 * examples and benchmark scenarios, labelled by a ground-truth policy
 * whose thresholds differ slightly from the rules thresholds.
 * Arms: current hybrid prompt (few-shot), core, core+rules,
 * core+rules+examples; sub-experiments on a subset: total token caps
 * 550/650/800 (200/400 total are below the core+signals floor and are
 * covered as infeasible in unit tests), example order reversed,
 * examples without rules.
 * 24 snapshots (6 per label): local CPU inference is seconds per
 * consult, so this bounds accuracy with wide CIs, stated in results.
 * Writes benchmark/results/knowledge-offline.json. Simulator accuracy
 * per arm is read from this file (measured, never assumed).
 */
import { writeFileSync } from "node:fs";
import { buildPrompt, validateCommand } from "../src/ai-brain.js";
import { buildKnowledgePrompt, forbiddenActions } from "../src/knowledge.js";
import { sanitizeForModel } from "../src/sensor.js";
import { mulberry32 } from "./lib/sim-llm.js";

const PORT = Number(process.env.AUTONODUS_MODEL_PORT ?? 11435);
const rng = mulberry32(777);
const r = (lo, hi) => lo + rng() * (hi - lo);

function label(s) {
  if (s.memoryPressure >= 0.88) return "ACTIVATE_CIRCUIT_BREAKER";
  if (s.dependencyRecentErrorRate >= 0.55 || s.dependencyRecentSlowRate >= 0.55)
    return "USE_CACHE_ONLY";
  if (s.eventLoopUtilization >= 0.92 || s.eventLoopDelayP95Ms >= 300 ||
      s.memoryPressure >= 0.82) return "ACTIVATE_THROTTLE";
  return "NORMAL_MODE";
}

const snapshots = [];
const perLabel = {};
while (snapshots.length < 24) {
  const s = {
    trigger: "monitor",
    memoryPressure: r(0.15, 0.97),
    eventLoopUtilization: r(0.1, 0.99),
    eventLoopDelayP95Ms: Math.round(r(5, 450)),
    dependencySamples: 120,
    dependencyRecentSamples: 30,
    dependencyRecentErrorRate: rng() < 0.5 ? r(0, 0.45) : r(0.45, 1),
    dependencyRecentSlowRate: rng() < 0.5 ? r(0, 0.45) : r(0.45, 1),
    dependencyErrorRate: 0
  };
  s.dependencyErrorRate = Math.min(1, s.dependencyRecentErrorRate * r(0.5, 0.9));
  const lab = label(s);
  if ((perLabel[lab] ?? 0) >= 6) continue;
  perLabel[lab] = (perLabel[lab] ?? 0) + 1;
  snapshots.push({ signals: s, label: lab });
}

async function consult(system, user) {
  const started = performance.now();
  const res = await fetch(`http://127.0.0.1:${PORT}/consult`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ system, user }),
    signal: AbortSignal.timeout(60000)
  });
  const data = await res.json().catch(() => null);
  const latencyMs = Math.round(performance.now() - started);
  if (!res.ok || !data) return { command: null, invalid: true, latencyMs, usage: data?.usage ?? null };
  let parsed = null;
  try { parsed = JSON.parse(data.text); } catch { /* invalid */ }
  const command = validateCommand(parsed);
  return { command, invalid: command === null, latencyMs, usage: data.usage };
}

function promptFor(arm, s) {
  if (arm === "hybrid") {
    return { system: buildPrompt({ fewShot: true }),
      user: JSON.stringify(sanitizeForModel(s)) };
  }
  const mode = arm.replace("hybrid-knowledge-", "");
  const built = buildKnowledgePrompt(s, { mode });
  return { system: built.system, user: built.user, selection: built.selection,
    estimatedTokens: built.estimatedTokens };
}

const pct = (a, p) => a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length * p)] : null;
function summarize(rows) {
  const n = rows.length;
  const correct = rows.filter((x) => x.correct).length;
  const acc = correct / n;
  const z = 1.96, den = 1 + z * z / n;
  const centre = (acc + z * z / (2 * n)) / den;
  const half = z * Math.sqrt(acc * (1 - acc) / n + z * z / (4 * n * n)) / den;
  return {
    n, correct, accuracy: acc,
    accuracyCi95: [Math.max(0, centre - half), Math.min(1, centre + half)],
    forbiddenRate: rows.filter((x) => x.forbidden).length / n,
    invalidRate: rows.filter((x) => x.invalid).length / n,
    latencyP50Ms: pct(rows.map((x) => x.latencyMs), 0.5),
    latencyP95Ms: pct(rows.map((x) => x.latencyMs), 0.95),
    meanPromptTokens: rows.reduce((a, x) => a + (x.usage?.promptTokenCount ?? 0), 0) / n
  };
}

async function runArm(name, makePrompt, subset = snapshots) {
  const rows = [];
  for (let i = 0; i < subset.length; i++) {
    const { signals, label: lab } = subset[i];
    const p = makePrompt(signals);
    const out = await consult(p.system, p.user);
    rows.push({ i, label: lab, command: out.command,
      correct: out.command === lab, invalid: out.invalid,
      forbidden: out.command ? forbiddenActions(signals).has(out.command) : false,
      latencyMs: out.latencyMs, usage: out.usage,
      estimatedTokens: p.estimatedTokens ?? null, selection: p.selection ?? null });
    if ((i + 1) % 12 === 0) console.log(`${name} ${i + 1}/${subset.length}`);
  }
  return { summary: summarize(rows), rows };
}

const arms = {};
for (const arm of ["hybrid", "hybrid-knowledge-core", "hybrid-knowledge-rules", "hybrid-knowledge-full"]) {
  arms[arm] = await runArm(arm, (s) => promptFor(arm, s));
  console.log(arm, JSON.stringify(arms[arm].summary));
}

const subset = snapshots.slice(0, 8);
const sub = {};
for (const cap of [550, 650, 800]) {
  sub[`cap-${cap}`] = await runArm(`cap-${cap}`, (s) => {
    const b = buildKnowledgePrompt(s, { mode: "full", budgetTokens: cap });
    return { system: b.system, user: b.user, selection: b.selection, estimatedTokens: b.estimatedTokens };
  }, subset);
  console.log(`cap-${cap}`, JSON.stringify(sub[`cap-${cap}`].summary));
}
sub["order-nearest-first"] = await runArm("order-nearest-first", (s) => {
  const b = buildKnowledgePrompt(s, { mode: "full", exampleOrder: "nearest-first" });
  return { system: b.system, user: b.user, selection: b.selection, estimatedTokens: b.estimatedTokens };
}, subset);
console.log("order-nearest-first", JSON.stringify(sub["order-nearest-first"].summary));
sub["examples-no-rules"] = await runArm("examples-no-rules", (s) => {
  const b = buildKnowledgePrompt(s, { mode: "examples" });
  return { system: b.system, user: b.user, selection: b.selection, estimatedTokens: b.estimatedTokens };
}, subset);
console.log("examples-no-rules", JSON.stringify(sub["examples-no-rules"].summary));

const out = {
  generatedAt: new Date().toISOString(),
  model: "Qwen2.5-1.5B-Instruct Q4_K_M local CPU",
  snapshots: snapshots.length, perLabel,
  labelPolicy: "breaker mem>=0.88; cache recentErr/slow>=0.55; throttle elu>=0.92|delay>=300|mem>=0.82; else normal",
  arms: Object.fromEntries(Object.entries(arms).map(([k, v]) => [k, v.summary])),
  subExperiments: Object.fromEntries(Object.entries(sub).map(([k, v]) => [k, v.summary])),
  rows: Object.fromEntries(Object.entries(arms).map(([k, v]) => [k, v.rows]))
};
writeFileSync(new URL("./results/knowledge-offline.json", import.meta.url), JSON.stringify(out, null, 2));
console.log("wrote benchmark/results/knowledge-offline.json");
