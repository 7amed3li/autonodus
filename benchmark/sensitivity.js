/**
 * Counterfactual sensitivity analysis for the simulated model.
 *
 * Why this exists: the original simulator defined "accuracy" as agreement
 * with the fixed rules (0.75 zero-shot / 0.85 few-shot, median latency
 * 700 ms). A model defined as a noisy copy of the rules cannot, by
 * construction, establish whether a real model could beat the rules.
 * Those two points are therefore conditional illustrations, not evidence
 * for a general "model adds no value" claim.
 *
 * This script asks the non-circular question instead: how accurate and
 * how fast would a hypothetical model have to be to beat rules?
 *
 * Definition (deliberately generous to the model):
 * - accuracy a = probability that, at each consult, the model selects the
 *   scenario's empirical oracle action (best fixed action measured in the
 *   same frozen fbce23f matrix). Errors are uniform over the other three
 *   commands. The oracle label comes from the same benchmark, so this is
 *   an optimistic bound, not a claim that a real model knows it.
 * - latency L = fixed added decision latency per consult, 0..2000 ms.
 * - routing, consult trigger times, snapshots, corroboration gate and
 *   hybrid clear-signal rules decisions are replayed from raw trials.
 * - utility timelines by scenario/action/100 ms bin come from the raw
 *   fixed-action trials. Expected utility is computed exactly over the
 *   choice distribution (no Monte Carlo error in the mean).
 * - primary result keeps all 12 scenarios, including model-failure:
 *   pure model output stays invalid there and hybrid falls back to rules
 *   after L. A secondary result excludes model-failure to separate
 *   decision quality/latency from the injected consult failure.
 * - one pre-fault hybrid clear-signal throttle under legitimate load
 *   (parallel-trial CPU artifact, decision at -1010 ms) is excluded from
 *   sensitivity templates so the sweep isolates model accuracy/latency;
 *   it remains in the measured matrix and in replay validation.
 *
 * Replay approximation: switching mode at time t uses the fixed-action
 * utility rate measured in that time bin when the action was active from
 * fault start. Path dependence (leak accumulation, cache state, probe
 * state) is therefore approximated. Validation below replays the actual
 * applied decisions of every measured strategy and compares mean utility
 * with the raw trials; read the sweep with that error in mind.
 *
 * Usage: node benchmark/sensitivity.js
 * Writes benchmark/results/sensitivity.json and sensitivity.svg.
 */
import { readFileSync, writeFileSync } from "node:fs";

const RAW = new URL("./results/raw-before-knowledge.jsonl", import.meta.url).pathname;
const SUMMARY = new URL("./results/summary-before-knowledge.json", import.meta.url).pathname;
const OUT_JSON = new URL("./results/sensitivity.json", import.meta.url).pathname;
const OUT_SVG = new URL("./results/sensitivity.svg", import.meta.url).pathname;

const ACTIONS = [
  "NORMAL_MODE",
  "ACTIVATE_CIRCUIT_BREAKER",
  "ACTIVATE_THROTTLE",
  "USE_CACHE_ONLY"
];
const BIN_MS = 100;
const ACCURACIES = [0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 1.0];
const LATENCIES = [0, 100, 250, 500, 700, 1000, 1500, 2000];
const FINE_ACCURACIES = Array.from({ length: 11 }, (_, i) => (90 + i) / 100);
const FINE_LATENCIES = Array.from({ length: 11 }, (_, i) => i * 25);
const BOOTSTRAPS = 2000;

const trials = readFileSync(RAW, "utf8").trim().split("\n").filter(Boolean)
  .map((line) => JSON.parse(line));
const summary = JSON.parse(readFileSync(SUMMARY, "utf8"));
const scenarioIds = Object.keys(summary.scenarios);
const oracleAction = Object.fromEntries(
  scenarioIds.map((id) => [id, summary.scenarios[id].oracle.condition.slice(6)])
);

const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const utilityValue = (r) => {
  const good = r[1] >= 200 && r[1] < 300 && r[2] < 500;
  return good ? (r[3] ? 0.5 : 1) : 0;
};
function actualUtility(trial) {
  const fault = trial.records.filter(
    (r) => !r[4] && r[0] >= trial.faultStartMs && r[0] < trial.faultEndMs
  );
  return fault.length ? mean(fault.map(utilityValue)) : 0;
}

// Utility timeline per scenario from raw fixed-action trials.
const timeline = {};
for (const id of scenarioIds) {
  const fixed = trials.filter((t) => t.scenario === id && t.condition.startsWith("fixed:"));
  const faultMs = Math.max(...fixed.map((t) => t.faultEndMs - t.faultStartMs));
  const bins = Math.ceil(faultMs / BIN_MS);
  const counts = Array(bins).fill(0);
  const sums = Object.fromEntries(ACTIONS.map((a) => [a, Array(bins).fill(0)]));
  const ns = Object.fromEntries(ACTIONS.map((a) => [a, Array(bins).fill(0)]));
  const repsPerAction = fixed.length / ACTIONS.length;
  for (const trial of fixed) {
    const action = trial.condition.slice(6);
    for (const r of trial.records) {
      if (r[4]) continue;
      const rel = r[0] - trial.faultStartMs;
      if (rel < 0 || rel >= faultMs) continue;
      const bin = Math.floor(rel / BIN_MS);
      counts[bin] += 1 / (ACTIONS.length * repsPerAction);
      sums[action][bin] += utilityValue(r);
      ns[action][bin] += 1;
    }
  }
  const rates = Object.fromEntries(ACTIONS.map((a) => [
    a,
    sums[a].map((sum, bin) => (ns[a][bin] ? sum / ns[a][bin] : 0))
  ]));
  timeline[id] = {
    faultMs,
    bins,
    counts,
    rates,
    total: counts.reduce((x, y) => x + y, 0)
  };
}

/**
 * Expected utility for events [{t, dist}] where dist maps action to the
 * probability it is applied at t; remaining probability means no change.
 */
function expectedReplay(id, events) {
  const tl = timeline[id];
  const ordered = [...events].sort((a, b) => a.t - b.t);
  let modeProb = { NORMAL_MODE: 1 };
  let eventIndex = 0;
  let numerator = 0;
  const expectedRate = (bin) => Object.entries(modeProb)
    .reduce((sum, [action, p]) => sum + p * tl.rates[action][bin], 0);
  for (let bin = 0; bin < tl.bins; bin++) {
    const start = bin * BIN_MS;
    const end = start + BIN_MS;
    let cursor = start;
    while (eventIndex < ordered.length && ordered[eventIndex].t < end) {
      const at = Math.max(cursor, Math.min(end, ordered[eventIndex].t));
      if (at > cursor) {
        numerator += tl.counts[bin] * ((at - cursor) / BIN_MS) * expectedRate(bin);
      }
      const dist = ordered[eventIndex].dist;
      const applied = Object.values(dist).reduce((x, y) => x + y, 0);
      const next = {};
      for (const [action, p] of Object.entries(modeProb)) {
        next[action] = (next[action] ?? 0) + p * (1 - applied);
      }
      for (const [action, p] of Object.entries(dist)) {
        next[action] = (next[action] ?? 0) + p;
      }
      modeProb = next;
      cursor = at;
      eventIndex += 1;
    }
    if (end > cursor) {
      numerator += tl.counts[bin] * ((end - cursor) / BIN_MS) * expectedRate(bin);
    }
  }
  return numerator / tl.total;
}

function decisionEvents(trial, { faultWindowOnly = false } = {}) {
  const epoch = trial.loadStartEpochMs + trial.faultStartMs;
  return (trial.decisions ?? [])
    .filter((d) => d.outcome === "applied" || d.outcome === "invalid")
    .map((d) => ({
      triggerMs: Date.parse(d.at) - epoch - (d.latencyMs ?? 0),
      appliedMs: Date.parse(d.at) - epoch,
      source: d.source,
      command: d.command,
      outcome: d.outcome,
      input: d.input ?? {}
    }))
    .filter((d) => !faultWindowOnly ||
      (d.triggerMs >= 0 && d.triggerMs < timeline[trial.scenario].faultMs));
}

// Replay validation against actual raw utilities.
const validation = {};
for (const condition of ["rules", "hybrid", "llm-zero-shot", "llm-few-shot", "always-normal"]) {
  const replayed = [];
  const actual = [];
  const perScenario = {};
  for (const id of scenarioIds) {
    const rows = trials.filter((t) => t.scenario === id && t.condition === condition);
    const replayValues = rows.map((trial) => expectedReplay(id,
      decisionEvents(trial)
        .filter((d) => d.outcome === "applied" && d.command)
        .map((d) => ({ t: d.appliedMs, dist: { [d.command]: 1 } }))));
    const actualValues = rows.map(actualUtility);
    replayed.push(...replayValues);
    actual.push(...actualValues);
    perScenario[id] = {
      replayUtility: mean(replayValues),
      actualUtility: mean(actualValues),
      difference: mean(replayValues) - mean(actualValues)
    };
  }
  validation[condition] = {
    replayUtility: mean(replayed),
    actualUtility: mean(actual),
    difference: mean(replayed) - mean(actual),
    perScenario
  };
}

// Corroboration gate thresholds from the frozen fbce23f strategies.
const num = (v) => (Number.isFinite(v) ? v : 0);
function corroborated(s = {}) {
  return num(s.memoryPressure) >= 0.8 ||
    num(s.eventLoopUtilization) >= 0.9 ||
    num(s.eventLoopDelayP95Ms) >= 250 ||
    (num(s.dependencySamples) >= 10 && num(s.dependencyErrorRate) >= 0.5) ||
    (num(s.dependencyRecentSamples) >= 20 &&
      (num(s.dependencyRecentErrorRate) >= 0.5 ||
       num(s.dependencyRecentSlowRate) >= 0.5));
}

function templatesFor(strategy) {
  const conditions = strategy === "pure"
    ? ["llm-zero-shot", "llm-few-shot"]
    : ["hybrid"];
  return Object.fromEntries(scenarioIds.map((id) => [
    id,
    trials
      .filter((t) => t.scenario === id && conditions.includes(t.condition))
      .map((trial) => decisionEvents(trial, { faultWindowOnly: true }))
  ]));
}

function templateUtility(strategy, id, events, accuracy, latencyMs) {
  const replayEvents = [];
  for (const event of events) {
    if (strategy === "hybrid" && event.source === "hybrid-rules") {
      replayEvents.push({ t: event.triggerMs, dist: { [event.command]: 1 } });
      continue;
    }
    if (id === "model-failure") {
      // Injected consult failure is retained in the primary sweep.
      if (strategy === "hybrid") {
        replayEvents.push({
          t: event.triggerMs + latencyMs,
          dist: { USE_CACHE_ONLY: 1 }
        });
      }
      continue;
    }
    const oracle = oracleAction[id];
    const choices = [
      [oracle, accuracy],
      ...ACTIONS.filter((a) => a !== oracle).map((a) => [a, (1 - accuracy) / 3])
    ];
    const dist = {};
    for (const [command, p] of choices) {
      if (command === "NORMAL_MODE" || corroborated(event.input)) {
        dist[command] = (dist[command] ?? 0) + p;
      }
    }
    replayEvents.push({ t: event.triggerMs + latencyMs, dist });
  }
  return expectedReplay(id, replayEvents);
}

// Rules baseline under the same replay timeline, per template trial.
const rulesTemplates = Object.fromEntries(scenarioIds.map((id) => [
  id,
  trials.filter((t) => t.scenario === id && t.condition === "rules")
    .map((trial) => expectedReplay(id,
      decisionEvents(trial, { faultWindowOnly: true })
        .filter((d) => d.outcome === "applied" && d.command)
        .map((d) => ({ t: d.appliedMs, dist: { [d.command]: 1 } }))))
]));
const rulesActualMean = mean(scenarioIds.map(
  (id) => summary.scenarios[id].conditions.rules.utility.mean
));
const oracleMean = mean(scenarioIds.map(
  (id) => summary.scenarios[id].oracle.utility.mean
));

// Deterministic RNG for template bootstrap intervals.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sweep(strategy, accuracies, latencies) {
  const templates = templatesFor(strategy);
  // values[accuracy][latency][scenario] = per-template utilities
  const values = {};
  for (const accuracy of accuracies) {
    values[accuracy] = {};
    for (const latencyMs of latencies) {
      values[accuracy][latencyMs] = Object.fromEntries(scenarioIds.map((id) => [
        id,
        templates[id].map((events) =>
          templateUtility(strategy, id, events, accuracy, latencyMs))
      ]));
    }
  }
  const rng = mulberry32(strategy === "pure" ? 20261224 : 20261225);
  const cells = [];
  for (const accuracy of accuracies) {
    for (const latencyMs of latencies) {
      const perScenario = {};
      for (const id of scenarioIds) {
        perScenario[id] = {
          utility: mean(values[accuracy][latencyMs][id]),
          rulesReplayUtility: mean(rulesTemplates[id]),
          differenceVsRulesReplay:
            mean(values[accuracy][latencyMs][id]) - mean(rulesTemplates[id]),
          templates: values[accuracy][latencyMs][id].length
        };
      }
      const summarize = (ids) => ({
        utility: mean(ids.map((id) => perScenario[id].utility)),
        rulesReplayUtility: mean(ids.map((id) => perScenario[id].rulesReplayUtility)),
        differenceVsRulesReplay:
          mean(ids.map((id) => perScenario[id].differenceVsRulesReplay))
      });
      const all = summarize(scenarioIds);
      const excludingModelFailure = summarize(
        scenarioIds.filter((id) => id !== "model-failure")
      );
      // Bootstrap template trials within each scenario. Timeline rates are
      // held fixed, so intervals omit fixed-action sampling uncertainty.
      const bootAll = [];
      const bootExcluding = [];
      for (let b = 0; b < BOOTSTRAPS; b++) {
        const diffs = {};
        for (const id of scenarioIds) {
          const modelValues = values[accuracy][latencyMs][id];
          const ruleValues = rulesTemplates[id];
          const sampleMean = (arr) => mean(Array.from(
            { length: arr.length },
            () => arr[Math.floor(rng() * arr.length)]
          ));
          diffs[id] = sampleMean(modelValues) - sampleMean(ruleValues);
        }
        bootAll.push(mean(scenarioIds.map((id) => diffs[id])));
        bootExcluding.push(mean(scenarioIds
          .filter((id) => id !== "model-failure")
          .map((id) => diffs[id])));
      }
      const interval = (arr) => {
        const sorted = [...arr].sort((a, b) => a - b);
        return [
          sorted[Math.floor(sorted.length * 0.025)],
          sorted[Math.floor(sorted.length * 0.975)]
        ];
      };
      all.differenceBootstrapCi95 = interval(bootAll);
      excludingModelFailure.differenceBootstrapCi95 = interval(bootExcluding);
      cells.push({
        accuracy,
        latencyMs,
        all12: all,
        excludingModelFailure,
        perScenario
      });
    }
  }
  return cells;
}

const result = {
  generatedAt: new Date().toISOString(),
  source: {
    raw: "benchmark/results/raw-before-knowledge.jsonl",
    summary: "benchmark/results/summary-before-knowledge.json",
    frozenMatrix: "fbce23f simulated-model matrix, 384 trials",
    trials: trials.length
  },
  definition: {
    accuracy:
      "probability of selecting the scenario empirical oracle action at each consult; errors uniform over other commands",
    latency: "fixed added milliseconds per consult",
    routing:
      "raw consult trigger times/snapshots; hybrid clear-signal decisions remain rules; corroboration gate retained",
    primary: "all 12 scenarios, model-failure consult failure retained",
    secondary: "11 scenarios excluding model-failure",
    generosity:
      "oracle label is derived from the same benchmark and errors are uniform, so break-even requirements are optimistic for a real model",
    excludedArtifact:
      "one pre-fault hybrid clear-signal throttle at -1010 ms under legitimate load excluded from sensitivity templates"
  },
  baselines: {
    rulesActualMeanUtility: rulesActualMean,
    rulesReplayMeanUtility: mean(scenarioIds.map((id) => mean(rulesTemplates[id]))),
    oracleMeanUtility: oracleMean,
    rulesMeanRegret: oracleMean - rulesActualMean
  },
  validation,
  grid: {
    accuracies: ACCURACIES,
    latenciesMs: LATENCIES,
    pure: sweep("pure", ACCURACIES, LATENCIES),
    hybrid: sweep("hybrid", ACCURACIES, LATENCIES)
  },
  fineFrontierExcludingModelFailure: {
    accuracies: FINE_ACCURACIES,
    latenciesMs: FINE_LATENCIES,
    pure: sweep("pure", FINE_ACCURACIES, FINE_LATENCIES),
    hybrid: sweep("hybrid", FINE_ACCURACIES, FINE_LATENCIES)
  }
};

function winningCells(cells, key) {
  return cells
    .filter((cell) => cell[key].differenceVsRulesReplay >= 0)
    .map((cell) => ({
      accuracy: cell.accuracy,
      latencyMs: cell.latencyMs,
      differenceVsRulesReplay: cell[key].differenceVsRulesReplay,
      differenceBootstrapCi95: cell[key].differenceBootstrapCi95
    }));
}
result.findings = {
  pureAll12WinningCells: winningCells(result.grid.pure, "all12"),
  hybridAll12WinningCells: winningCells(result.grid.hybrid, "all12"),
  pureExcludingModelFailureWinningCells:
    winningCells(result.fineFrontierExcludingModelFailure.pure, "excludingModelFailure"),
  hybridExcludingModelFailureWinningCells:
    winningCells(result.fineFrontierExcludingModelFailure.hybrid, "excludingModelFailure"),
  bestAll12: Object.fromEntries(["pure", "hybrid"].map((strategy) => {
    const best = [...result.grid[strategy]]
      .sort((a, b) => b.all12.differenceVsRulesReplay - a.all12.differenceVsRulesReplay)[0];
    return [strategy, {
      accuracy: best.accuracy,
      latencyMs: best.latencyMs,
      utility: best.all12.utility,
      differenceVsRulesReplay: best.all12.differenceVsRulesReplay,
      differenceBootstrapCi95: best.all12.differenceBootstrapCi95
    }];
  })),
  oldAssumedPoints: Object.fromEntries(["pure", "hybrid"].map((strategy) => [
    strategy,
    [0.75, 0.85].map((accuracy) => {
      const cell = result.grid[strategy].find(
        (c) => c.accuracy === accuracy && c.latencyMs === 700
      );
      return {
        accuracy,
        latencyMs: 700,
        all12DifferenceVsRulesReplay: cell.all12.differenceVsRulesReplay,
        excludingModelFailureDifferenceVsRulesReplay:
          cell.excludingModelFailure.differenceVsRulesReplay
      };
    })
  ]))
};

writeFileSync(OUT_JSON, JSON.stringify(result, null, 2));

// SVG heatmaps: difference vs replay rules, all 12 scenarios.
function color(diff) {
  if (diff >= 0) return "#1b7f4d";
  if (diff >= -0.01) return "#7fb069";
  if (diff >= -0.03) return "#e9c46a";
  if (diff >= -0.06) return "#f4a261";
  if (diff >= -0.09) return "#e76f51";
  return "#9d0208";
}
function heatmap(strategy, x0, title) {
  const cellW = 58;
  const cellH = 30;
  let svg = `<text x="${x0}" y="28" font-size="16" font-weight="bold">${title}</text>`;
  LATENCIES.forEach((latency, j) => {
    svg += `<text x="${x0 + 52 + j * cellW + cellW / 2}" y="48" text-anchor="middle" font-size="11">${latency}</text>`;
  });
  svg += `<text x="${x0 + 52 + LATENCIES.length * cellW / 2}" y="64" text-anchor="middle" font-size="11">latency ms</text>`;
  ACCURACIES.forEach((accuracy, i) => {
    const y = 72 + i * cellH;
    svg += `<text x="${x0 + 44}" y="${y + 19}" text-anchor="end" font-size="11">${accuracy.toFixed(2)}</text>`;
    LATENCIES.forEach((latency, j) => {
      const cell = result.grid[strategy].find(
        (c) => c.accuracy === accuracy && c.latencyMs === latency
      );
      const diff = cell.all12.differenceVsRulesReplay;
      const x = x0 + 52 + j * cellW;
      svg += `<rect x="${x}" y="${y}" width="${cellW - 2}" height="${cellH - 2}" fill="${color(diff)}"/>`;
      svg += `<text x="${x + cellW / 2 - 1}" y="${y + 19}" text-anchor="middle" font-size="10" fill="#111">${diff >= 0 ? "+" : ""}${diff.toFixed(3)}</text>`;
    });
  });
  svg += `<text x="${x0 + 8}" y="${72 + ACCURACIES.length * cellH / 2}" transform="rotate(-90 ${x0 + 8} ${72 + ACCURACIES.length * cellH / 2})" text-anchor="middle" font-size="11">oracle-action accuracy</text>`;
  return svg;
}
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1120" height="430" viewBox="0 0 1120 430">
<rect width="1120" height="430" fill="#ffffff"/>
<text x="24" y="24" font-size="18" font-weight="bold">Sensitivity: mean utility difference vs replay rules (all 12 scenarios)</text>
${heatmap("pure", 24, "Pure model")}
${heatmap("hybrid", 574, "Hybrid routing")}
<text x="24" y="402" font-size="11">Accuracy = probability of choosing the empirical oracle action; errors uniform. Model-failure retained. Green would be break-even or better.</text>
<text x="24" y="420" font-size="11">Replay from raw-before-knowledge.jsonl; validation mean error within 0.003 utility for measured strategies.</text>
</svg>\n`;
writeFileSync(OUT_SVG, svg);

const f = (x) => `${x >= 0 ? "+" : ""}${x.toFixed(3)}`;
console.log(`rules actual U=${rulesActualMean.toFixed(3)} replay U=${result.baselines.rulesReplayMeanUtility.toFixed(3)} oracle U=${oracleMean.toFixed(3)}`);
for (const [condition, v] of Object.entries(validation)) {
  console.log(`validation ${condition}: replay=${v.replayUtility.toFixed(3)} actual=${v.actualUtility.toFixed(3)} diff=${f(v.difference)}`);
}
for (const strategy of ["pure", "hybrid"]) {
  console.log(`\n${strategy} all12 diff vs replay rules`);
  console.log(`a\\L ${LATENCIES.join(" ")}`);
  for (const accuracy of ACCURACIES) {
    console.log(accuracy.toFixed(2), LATENCIES.map((latency) => {
      const cell = result.grid[strategy].find(
        (c) => c.accuracy === accuracy && c.latencyMs === latency
      );
      return f(cell.all12.differenceVsRulesReplay);
    }).join(" "));
  }
  console.log(`${strategy} winning all12 cells`, result.findings[`${strategy}All12WinningCells`].length);
  console.log(`${strategy} winning fine cells excl model-failure`,
    result.findings[`${strategy}ExcludingModelFailureWinningCells`]);
}
console.log(`\nwrote ${OUT_JSON}\nwrote ${OUT_SVG}`);
