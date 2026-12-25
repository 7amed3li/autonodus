/**
 * Analysis: per-trial metrics, aggregation with t-based 95% CIs,
 * oracle (best fixed action) and decision regret per scenario.
 *
 * Utility (fault window, legit clients): U = freshGood + 0.5 * staleGood,
 * where good = 2xx with latency < 500 ms SLO. Stale cache successes count
 * half: they serve users but with old data. Sensitivity to the 0.5 weight
 * is reported in the paper.
 *
 * Model cost: tokens are measured (simulated counts when modelMode is
 * "simulated"); money uses an explicitly assumed price of USD 0.10 per
 * 1M input tokens and USD 0.40 per 1M output tokens for illustration.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { SCENARIOS } from "./lib/scenarios.js";
import { forbiddenActions } from "../src/knowledge.js";

const IN = process.argv[2] ?? new URL("./results/raw.jsonl", import.meta.url).pathname;
const trials = readFileSync(IN, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const SLO_MS = 500;
const PRICE_IN = 0.10 / 1e6, PRICE_OUT = 0.40 / 1e6; // assumed, USD/token

const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
// t critical values for 95% CI, df 1..10
const T = [null, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228];
function ci95(a) {
  if (a.length < 2) return { mean: a[0] ?? null, half: null, n: a.length };
  const m = mean(a);
  const sd = Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1));
  const t = T[Math.min(a.length - 1, 10)] ?? 1.96;
  return { mean: m, half: t * sd / Math.sqrt(a.length), n: a.length };
}

function trialMetrics(t) {
  const legit = t.records.filter((r) => !r[4]);
  const fault = legit.filter((r) => r[0] >= t.faultStartMs && r[0] < t.faultEndMs);
  const base = legit.filter((r) => r[0] < t.faultStartMs);
  const ok = (r) => r[1] >= 200 && r[1] < 300;
  const good = (r) => ok(r) && r[2] < SLO_MS;
  const freshGood = fault.filter((r) => good(r) && !r[3]).length;
  const staleGood = fault.filter((r) => good(r) && r[3]).length;
  const utility = fault.length ? (freshGood + 0.5 * staleGood) / fault.length : 0;
  // recovery: first 500ms bucket after fault end with success >= 95%,
  // sustained for the next bucket too
  let recoveryMs = null;
  for (let start = t.faultEndMs; start < t.faultEndMs + 2000; start += 250) {
    const bucket = legit.filter((r) => r[0] >= start && r[0] < start + 500);
    const next = legit.filter((r) => r[0] >= start + 500 && r[0] < start + 1000);
    const rate = (b) => b.length ? b.filter(ok).length / b.length : 0;
    if (bucket.length >= 5 && rate(bucket) >= 0.95 && (next.length < 5 || rate(next) >= 0.9)) {
      recoveryMs = start - t.faultEndMs; break;
    }
  }
  const decisions = t.decisions ?? [];
  const applied = decisions.filter((d) => d.outcome === "applied" && d.command);
  const mitigations = applied.filter((d) => d.command !== "NORMAL_MODE");
  // Detection+decision time: first applied mitigation relative to fault
  // start. Null when no mitigation applied or epoch anchor missing
  // (pre-signals raw files); never inferred.
  let firstMitigationMs = null;
  if (t.loadStartEpochMs && mitigations.length) {
    const times = mitigations.map((d) => Date.parse(d.at)).filter(Number.isFinite);
    if (times.length) {
      firstMitigationMs = Math.min(...times) - (t.loadStartEpochMs + t.faultStartMs);
    }
  }
  const consults = decisions.filter((d) => d.usage);
  const vetoed = decisions.filter((d) => d.vetoed).length;
  const forbiddenExecuted = applied.filter((d) =>
    d.input && forbiddenActions(d.input).has(d.command)).length;
  const consultLatencies = consults.map((d) => d.latencyMs).filter((v) => v != null);
  const promptTokens = consults.map((d) => d.usage.promptTokenCount ?? 0);
  const tokensIn = consults.reduce((a, d) => a + (d.usage.promptTokenCount ?? 0), 0);
  const tokensOut = consults.reduce((a, d) => a + (d.usage.candidatesTokenCount ?? 0), 0);
  return {
    scenario: t.scenario, condition: t.condition, rep: t.rep,
    nFault: fault.length,
    successRate: fault.length ? fault.filter(ok).length / fault.length : 0,
    goodRate: fault.length ? fault.filter(good).length / fault.length : 0,
    staleRate: fault.length ? fault.filter((r) => r[3]).length / fault.length : 0,
    utility,
    baseSuccess: base.length ? base.filter(ok).length / base.length : null,
    p50: pct(fault.map((r) => r[2]), 0.5),
    p95: pct(fault.map((r) => r[2]), 0.95),
    p99: pct(fault.map((r) => r[2]), 0.99),
    recoveryMs,
    decisions: decisions.length,
    firstMitigationMs,
    mitigations: mitigations.length,
    mitigationCommands: mitigations.map((d) => d.command),
    consults: consults.length, tokensIn, tokensOut, vetoed, forbiddenExecuted,
    consultLatencyP50: pct(consultLatencies, 0.5),
    consultLatencyP95: pct(consultLatencies, 0.95),
    meanPromptTokens: promptTokens.length ? mean(promptTokens) : null,
    costUsd: tokensIn * PRICE_IN + tokensOut * PRICE_OUT,
    decisionLatencyMs: applied.map((d) => d.latencyMs).filter((v) => v != null),
    serverDied: Boolean(t.serverDied),
    error: t.error ?? null
  };
}

const metrics = trials.map(trialMetrics);
const byKey = new Map();
for (const m of metrics) {
  const k = `${m.scenario}|${m.condition}`;
  if (!byKey.has(k)) byKey.set(k, []);
  byKey.get(k).push(m);
}

const summary = {};
for (const scenario of SCENARIOS) {
  summary[scenario.id] = { name: scenario.name, expectMitigation: scenario.expectMitigation, conditions: {} };
  for (const [k, ms] of byKey) {
    const [sc, cond] = k.split("|");
    if (sc !== scenario.id) continue;
    summary[sc].conditions[cond] = {
      n: ms.length,
      utility: ci95(ms.map((m) => m.utility)),
      successRate: ci95(ms.map((m) => m.successRate)),
      goodRate: ci95(ms.map((m) => m.goodRate)),
      staleRate: ci95(ms.map((m) => m.staleRate)),
      p50: ci95(ms.map((m) => m.p50).filter((v) => v != null)),
      p95: ci95(ms.map((m) => m.p95).filter((v) => v != null)),
      p99: ci95(ms.map((m) => m.p99).filter((v) => v != null)),
      recoveryMs: ci95(ms.map((m) => m.recoveryMs).filter((v) => v != null)),
      recoveredTrials: ms.filter((m) => m.recoveryMs != null).length,
      mitigationsPerTrial: ci95(ms.map((m) => m.mitigations)),
      firstMitigationMs: ci95(ms.map((m) => m.firstMitigationMs).filter((v) => v != null)),
      consultsPerTrial: ci95(ms.map((m) => m.consults)),
      vetoedPerTrial: ci95(ms.map((m) => m.vetoed)),
      forbiddenExecuted: ms.reduce((a, m) => a + m.forbiddenExecuted, 0),
      consultLatencyP50: ci95(ms.map((m) => m.consultLatencyP50).filter((v) => v != null)),
      consultLatencyP95: ci95(ms.map((m) => m.consultLatencyP95).filter((v) => v != null)),
      meanPromptTokens: ci95(ms.map((m) => m.meanPromptTokens).filter((v) => v != null)),
      costUsdPerTrial: ci95(ms.map((m) => m.costUsd)),
      serverDeaths: ms.filter((m) => m.serverDied).length,
      errors: ms.filter((m) => m.error).length
    };
  }
  // oracle = best fixed action by mean utility; regret per strategy
  const fixed = Object.entries(summary[scenario.id].conditions)
    .filter(([c]) => c.startsWith("fixed:"));
  if (fixed.length) {
    const [oracleCond, oracle] = fixed.sort((a, b) => b[1].utility.mean - a[1].utility.mean)[0];
    summary[scenario.id].oracle = { condition: oracleCond, utility: oracle.utility };
    for (const [cond, c] of Object.entries(summary[scenario.id].conditions)) {
      c.regret = oracle.utility.mean - c.utility.mean;
    }
  }
}

const out = {
  generatedAt: new Date().toISOString(),
  trials: trials.length,
  modelMode: trials[0]?.modelMode ?? "unknown",
  sloMs: SLO_MS,
  utilityDefinition: "freshGood + 0.5*staleGood over fault-window legit requests; good = 2xx and latency < SLO",
  assumedPriceUsdPerToken: { input: PRICE_IN, output: PRICE_OUT },
  scenarios: summary
};
const outPath = process.argv[3] ??
  new URL("./results/summary.json", import.meta.url).pathname;
writeFileSync(outPath, JSON.stringify(out, null, 2));

// human-readable table
const f = (x, d = 2) => x == null ? "-" : x.toFixed(d);
for (const scenario of SCENARIOS) {
  const s = summary[scenario.id];
  console.log(`\n## ${scenario.id} — ${scenario.name}`);
  if (s.oracle) console.log(`oracle: ${s.oracle.condition} U=${f(s.oracle.utility.mean, 3)}`);
  for (const [cond, c] of Object.entries(s.conditions).sort((a, b) => b[1].utility.mean - a[1].utility.mean)) {
    console.log(
      `${cond.padEnd(32)} U=${f(c.utility.mean, 3)}±${f(c.utility.half, 3)} regret=${f(c.regret, 3)} ` +
      `succ=${f(c.successRate.mean)} stale=${f(c.staleRate.mean)} p95=${f(c.p95.mean, 0)}ms ` +
      `rec=${c.recoveryMs.mean == null ? "-" : Math.round(c.recoveryMs.mean) + "ms"}(${c.recoveredTrials}/${c.n}) ` +
      `mit=${f(c.mitigationsPerTrial.mean, 1)} consults=${f(c.consultsPerTrial.mean, 1)} deaths=${c.serverDeaths}`);
  }
}
console.log(`\nwrote ${outPath}`);
