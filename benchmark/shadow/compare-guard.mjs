/**
 * Compare shadow2 guard benchmark subset (raw-shadow2-guard.jsonl)
 * rules/hybrid utility per scenario against the frozen warmup-gate
 * summary (benchmark/results/summary.json). Utility definition as
 * benchmark: freshGood + 0.5*staleGood over fault-window legit
 * requests; good = 2xx and latency < 500 ms. Fault window timing
 * mirrors benchmark/run.js (warmup 1200 ms, fault 3200 ms).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = path.resolve(here, "../results");
const raw = fs.readFileSync(path.join(results, process.argv[2] ?? "raw-shadow2-guard.jsonl"), "utf8")
  .trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const frozen = JSON.parse(fs.readFileSync(path.join(results, "summary.json"), "utf8"));

const SLO = 500;
function utility(trial) {
  const legit = trial.records.filter(([doneAt, , , , abusive]) =>
    !abusive && doneAt >= trial.faultStartMs && doneAt < trial.faultEndMs);
  if (!legit.length) return null;
  let fresh = 0, stale = 0;
  for (const [, status, latencyMs, isStale] of legit) {
    if (status >= 200 && status < 300 && latencyMs < SLO) {
      if (isStale) stale++; else fresh++;
    }
  }
  return (fresh + 0.5 * stale) / legit.length;
}

const byKey = {};
for (const t of raw) {
  if (t.error) { console.log("FAILED TRIAL", t.scenario, t.condition, t.error); continue; }
  const u = utility(t);
  if (u == null) continue;
  (byKey[`${t.scenario}|${t.condition}`] ??= []).push(u);
}
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

console.log(`trials=${raw.length}`);
console.log("scenario | condition | n | utility now | frozen | delta");
let worst = 0;
for (const key of Object.keys(byKey).sort()) {
  const [scenario, condition] = key.split("|");
  if (!["rules", "hybrid", "always-normal"].includes(condition)) continue;
  const now = mean(byKey[key]);
  const f = frozen.scenarios[scenario]?.conditions[condition]?.utility?.mean;
  const delta = f == null ? null : now - f;
  if (condition === "rules" && delta != null) worst = Math.min(worst, delta);
  console.log(`${scenario} | ${condition} | ${byKey[key].length} | ` +
    `${now.toFixed(3)} | ${f == null ? "-" : f.toFixed(3)} | ` +
    `${delta == null ? "-" : delta.toFixed(3)}`);
}
console.log(`worst rules delta: ${worst.toFixed(3)} (protocol revert bar: < -0.10 unexplained)`);
