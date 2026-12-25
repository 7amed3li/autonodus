/**
 * Benchmark orchestrator.
 * Conditions: 4 fixed actions (oracle/regret ground truth) + 5 strategies.
 * LLM strategies use the documented simulator (lib/sim-llm.js) unless
 * --real is passed AND AUTONODUS_GEMINI_KEY is set.
 *
 * Usage: node benchmark/run.js [--reps 4] [--fixed-reps 3] [--workers 3]
 *        [--only dep-fail,compound] [--out benchmark/results/raw.jsonl] [--real]
 */
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { SCENARIOS, CLEAR_FAULT, BASE_RPS } from "./lib/scenarios.js";
import { LoadGen, admin } from "./lib/loadgen.js";
import { mulberry32 } from "./lib/sim-llm.js";

const args = Object.fromEntries(
  process.argv.slice(2).join(" ").split("--").filter(Boolean)
    .map((s) => { const [k, ...v] = s.trim().split(/\s+/); return [k, v.join(" ") || true]; })
);
const REPS = Number(args.reps ?? 4);
const FIXED_REPS = Number(args["fixed-reps"] ?? 3);
// Per-scenario fixed-action reps, e.g. --fixed-reps-map memory-leak:12,dep-slow:12
// for scenarios whose oracle estimate is unstable at the default count.
const FIXED_REPS_MAP = Object.fromEntries(
  String(args["fixed-reps-map"] ?? "").split(",").filter(Boolean)
    .map((p) => { const [k, v] = p.split(":"); return [k, Number(v)]; })
    .filter(([, v]) => Number.isFinite(v) && v > 0));
const WORKERS = Number(args.workers ?? 3);
const OUT = args.out ?? new URL("./results/raw.jsonl", import.meta.url).pathname;
const REAL = Boolean(args.real && process.env.AUTONODUS_GEMINI_KEY);
const LOCAL = Boolean(args["local-model"]);
const MODEL_MODE = LOCAL ? "local-qwen2.5-1.5b-instruct-q4_k_m" : REAL ? "real-gemini" : "simulated";
const only = args.only ? String(args.only).split(",") : null;

const WARMUP_MS = 1200, FAULT_MS = 3200, RECOVERY_MS = 2000;
const FIXED_ACTIONS = ["NORMAL_MODE", "ACTIVATE_CIRCUIT_BREAKER", "ACTIVATE_THROTTLE", "USE_CACHE_ONLY"];
const ALL_STRATEGIES = ["rules", "always-normal", "llm-zero-shot", "llm-few-shot", "hybrid"];
const STRATEGIES = args.strategies ? String(args.strategies).split(",") : ALL_STRATEGIES;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash = (s) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);

async function runTrial(scenario, condition, rep) {
  const isFixed = condition.startsWith("fixed:");
  const strategy = isFixed ? "always-normal" : condition;
  const simSeed = hash(`${scenario.id}|${condition}|${rep}`);
  const nodeArgs = ["--expose-gc"];
  if (scenario.heapCapMB) nodeArgs.push(`--max-old-space-size=${scenario.heapCapMB}`);
  nodeArgs.push(new URL("./app/server.js", import.meta.url).pathname);
  const child = spawn(process.execPath, nodeArgs, {
    env: { ...process.env, BENCH_CONFIG: JSON.stringify({
      strategy, simSeed, simFailure: scenario.simFailure ?? null, realModel: REAL, localModel: LOCAL,
      memoryBudgetMB: scenario.heapCapMB ?? null
    }) },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    const to = setTimeout(() => reject(new Error("server start timeout " + stderr)), 8000);
    child.stdout.on("data", (d) => {
      buf += d;
      const m = buf.match(/READY (\d+)/);
      if (m) { clearTimeout(to); resolve(Number(m[1])); }
    });
    child.on("exit", (code) => { clearTimeout(to); reject(new Error(`server exited ${code} ${stderr}`)); });
  });

  const faultMs = scenario.faultMs ?? FAULT_MS;
  const load = new LoadGen(port);
  const profiles = [{ rps: scenario.rps ?? BASE_RPS, client: "legit" }];
  if (scenario.abusiveRps) profiles.push({ rps: scenario.abusiveRps, client: "abusive" });
  const loadStartEpochMs = Date.now();
  load.start(profiles);
  await sleep(WARMUP_MS);
  const faultStartMs = performance.now() - load.t0;
  await admin(port, "/__fault", scenario.fault);
  let reapply = null;
  if (isFixed) {
    const command = condition.slice(6);
    await admin(port, "/__apply", { command });
    reapply = setInterval(() => { admin(port, "/__apply", { command }).catch(() => {}); }, 1600);
  }
  await sleep(faultMs);
  const faultEndMs = performance.now() - load.t0;
  if (reapply) clearInterval(reapply);
  await admin(port, "/__fault", CLEAR_FAULT).catch(() => {});
  if (isFixed) await admin(port, "/__apply", { command: "NORMAL_MODE" }).catch(() => {});
  await sleep(RECOVERY_MS);
  load.stop();
  await load.drain(1000);
  let state = null;
  try { state = await admin(port, "/__state"); } catch { /* server may have OOMed */ }
  const serverDied = child.exitCode !== null;
  child.kill("SIGTERM");
  await sleep(150);
  if (child.exitCode === null) child.kill("SIGKILL");

  return {
    scenario: scenario.id, condition, rep, simSeed,
    modelMode: MODEL_MODE, loadStartEpochMs,
    faultStartMs: Math.round(faultStartMs), faultEndMs: Math.round(faultEndMs),
    serverDied,
    decisions: (state?.decisions ?? []).map((d) => ({
      at: d.at, trigger: d.trigger, source: d.source, command: d.command,
      outcome: d.outcome, latencyMs: d.latencyMs ?? null,
      usage: d.usage ?? null, input: d.input ?? null,
      knowledge: d.knowledge ?? null, vetoed: Boolean(d.vetoed),
      vetoedCommand: d.vetoedCommand ?? null, shadow: d.shadow ?? null
    })),
    // compact records: [doneAtMs, status, latencyMs, stale, abusive]
    records: load.records.map((r) => [
      Math.round(r.doneAtMs), r.status, Math.round(r.latencyMs),
      r.stale ? 1 : 0, r.client === "abusive" ? 1 : 0
    ])
  };
}

const jobs = [];
for (const scenario of SCENARIOS) {
  if (only && !only.includes(scenario.id)) continue;
  for (const a of FIXED_ACTIONS)
    for (let rep = 0; rep < (FIXED_REPS_MAP[scenario.id] ?? FIXED_REPS); rep++)
    jobs.push({ scenario, condition: `fixed:${a}`, rep });
  for (const s of STRATEGIES) for (let rep = 0; rep < REPS; rep++)
    jobs.push({ scenario, condition: s, rep });
}
// seeded shuffle: random order mitigates machine drift confounding
const rng = mulberry32(20261224);
for (let i = jobs.length - 1; i > 0; i--) {
  const j = Math.floor(rng() * (i + 1));
  [jobs[i], jobs[j]] = [jobs[j], jobs[i]];
}

writeFileSync(OUT, "");
console.log(`jobs=${jobs.length} workers=${WORKERS} modelMode=${MODEL_MODE} out=${OUT}`);
let done = 0, failed = 0;
const t0 = Date.now();
async function worker() {
  while (jobs.length) {
    const job = jobs.pop();
    try {
      const result = await runTrial(job.scenario, job.condition, job.rep);
      appendFileSync(OUT, JSON.stringify(result) + "\n");
    } catch (e) {
      failed++;
      appendFileSync(OUT, JSON.stringify({
        scenario: job.scenario.id, condition: job.condition, rep: job.rep,
        error: String(e.message ?? e), records: [], decisions: []
      }) + "\n");
    }
    done++;
    if (done % 20 === 0) console.log(`${done} done, ${failed} failed, ${Math.round((Date.now() - t0) / 1000)}s`);
  }
}
await Promise.all(Array.from({ length: WORKERS }, worker));
console.log(`ALL DONE ${done} trials, ${failed} failed, ${Math.round((Date.now() - t0) / 1000)}s`);
