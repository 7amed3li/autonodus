/**
 * Shadow prediction evaluation. Protocol: benchmark/PREDICTION_PROTOCOL.md
 * Synthetic slow-degradation signal traces; train/validation/test use
 * disjoint seeds and shifted parameter ranges. No actions are executed.
 */
import { writeFileSync } from "node:fs";
import {
  ShadowPredictor, trainLogistic, fitPlatt, brierScore,
  expectedCalibrationError, eventOccurred, riskSignals, sigmoid
} from "../src/predictor.js";

const DURATION = 300;
const HORIZON = 60;
const TYPES = ["memory", "dependency", "saturation"];
const FAMILIES = ["memory-leak", "dependency-ramp", "saturation-ramp", "compound",
  "seasonal-healthy", "step-healthy", "transient-healthy", "partial-healthy"];

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const between = (r, lo, hi) => lo + r() * (hi - lo);
const noise = (r, sd) => (r() + r() + r() - 1.5) * 2 * sd / 1.5;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function makeTrace(family, seed, split) {
  const r = rng(seed);
  const shift = split === "test" ? 1 : 0;
  const eventT = between(r, 130 - 20 * shift, 240 + 20 * shift);
  const mem0 = between(r, 0.42, 0.55);
  const phase = between(r, 0, Math.PI * 2);
  const spikeT = between(r, 70, 220);
  const snaps = [];
  for (let t = 0; t < DURATION; t++) {
    let mem = 0.46, err = 0.02, slow = 0.04, elu = 0.32, delay = 25;
    const frac = clamp(t / eventT, 0, 1.15);
    if (family === "memory-leak") {
      mem = mem0 + (0.97 - mem0) * frac - 0.025 * ((t % 20) / 20);
      elu = 0.32 + 0.25 * frac;
    } else if (family === "dependency-ramp") {
      slow = 0.05 + 0.85 * frac * frac;
      err = 0.02 + 0.55 * frac * frac;
      elu = 0.32 + 0.2 * frac;
    } else if (family === "saturation-ramp") {
      elu = 0.35 + 0.65 * frac;
      delay = 30 + 360 * frac * frac;
      mem = 0.46 + 0.15 * frac;
    } else if (family === "compound") {
      mem = mem0 + 0.45 * frac;
      slow = 0.05 + 0.72 * frac;
      err = 0.02 + 0.4 * frac;
      elu = 0.35 + 0.6 * frac;
      delay = 30 + 240 * frac;
    } else if (family === "seasonal-healthy") {
      mem = 0.52 + 0.12 * Math.sin(t / 45 + phase);
      elu = 0.48 + 0.24 * Math.sin(t / 35 + phase + 1);
      slow = 0.16 + 0.1 * Math.sin(t / 50 + phase);
      delay = 60 + 70 * Math.max(0, Math.sin(t / 35 + phase + 1));
    } else if (family === "step-healthy") {
      const s = t >= 100 ? 1 : 0;
      mem = 0.45 + 0.17 * s;
      elu = 0.35 + 0.23 * s;
      slow = 0.05 + 0.2 * s;
      err = 0.02 + 0.08 * s;
      delay = 30 + 70 * s;
    } else if (family === "transient-healthy") {
      const g = Math.exp(-((t - spikeT) ** 2) / (2 * 8 ** 2));
      mem = 0.48 + 0.18 * g;
      slow = 0.05 + 0.38 * g;
      err = 0.02 + 0.25 * g;
      elu = 0.35 + 0.32 * g;
      delay = 30 + 130 * g;
    } else if (family === "partial-healthy") {
      mem = 0.55 + 0.04 * Math.sin(t / 40 + phase);
      err = 0.35;
      slow = 0.45;
      elu = 0.5;
      delay = 110;
    }
    const healthy = family.endsWith("healthy");
    snaps.push({
      memoryPressure: clamp(mem + noise(r, 0.008), 0.05, healthy ? 0.8 : 1.1),
      dependencyRecentErrorRate: clamp(err + noise(r, 0.015), 0, healthy ? 0.6 : 1),
      dependencyRecentSlowRate: clamp(slow + noise(r, 0.02), 0, healthy ? 0.6 : 1),
      eventLoopUtilization: clamp(elu + noise(r, 0.02), 0, healthy ? 0.85 : 1),
      eventLoopDelayP95Ms: clamp(delay + noise(r, 8), 0, healthy ? 220 : 600)
    });
  }
  let eventTime = null;
  const eventTypes = [];
  for (let t = 0; t < DURATION; t++) {
    const e = eventOccurred(snaps[t]);
    const hit = TYPES.filter((x) => e[x]);
    if (hit.length) { eventTime = t; eventTypes.push(...hit); break; }
  }
  return { family, seed, snaps, eventTime, eventTypes };
}

function makeSplit(split, perFamily, seedBase) {
  const traces = [];
  FAMILIES.forEach((family, fi) => {
    for (let i = 0; i < perFamily; i++) {
      traces.push(makeTrace(family, seedBase + fi * 100000 + i * 7919, split));
    }
  });
  return traces;
}

function collectTrainingSamples(traces) {
  const byType = Object.fromEntries(TYPES.map((t) => [t, []]));
  for (const trace of traces) {
    const p = new ShadowPredictor({ horizonSec: HORIZON });
    for (let t = 0; t < DURATION; t++) {
      if (trace.eventTime != null && t > trace.eventTime) break;
      const out = p.observe(trace.snaps[t], t);
      if (t < 10 || t % 5 !== 0) continue;
      for (const type of TYPES) {
        // Label: this type's event occurs within the horizon. Recompute
        // from snapshots so compound traces label each type honestly.
        let label = 0;
        for (let u = t + 1; u <= Math.min(DURATION - 1, t + HORIZON); u++) {
          if (eventOccurred(trace.snaps[u])[type]) { label = 1; break; }
        }
        byType[type].push({ features: out.detail[type].features, label });
      }
    }
  }
  return byType;
}

function collectPlattSamples(traces, weights) {
  const byType = Object.fromEntries(TYPES.map((t) => [t, []]));
  for (const trace of traces) {
    const p = new ShadowPredictor({ horizonSec: HORIZON, weights });
    for (let t = 0; t < DURATION; t++) {
      if (trace.eventTime != null && t > trace.eventTime) break;
      const out = p.observe(trace.snaps[t], t);
      if (t < 10 || t % 5 !== 0) continue;
      for (const type of TYPES) {
        let label = 0;
        for (let u = t + 1; u <= Math.min(DURATION - 1, t + HORIZON); u++) {
          if (eventOccurred(trace.snaps[u])[type]) { label = 1; break; }
        }
        const raw = clamp(out.detail[type].rawProbability, 1e-9, 1 - 1e-9);
        byType[type].push({ logit: Math.log(raw / (1 - raw)), label });
      }
    }
  }
  return byType;
}

function evaluatePolicy(traces, alertAt) {
  const perTrace = [];
  let falseAlerts = 0, detected = 0, events = 0;
  const leads = [];
  for (const trace of traces) {
    const alerts = alertAt(trace);
    const kept = [];
    let nextAllowed = -Infinity;
    for (const t of alerts) {
      if (t < nextAllowed) continue;
      if (trace.eventTime != null && t > trace.eventTime) continue;
      kept.push(t);
      nextAllowed = t + HORIZON;
    }
    let falseHere = 0;
    for (const t of kept) {
      const trueAlert = trace.eventTime != null &&
        trace.eventTime > t && trace.eventTime <= t + HORIZON;
      const atEvent = trace.eventTime === t;
      if (!trueAlert && !atEvent) falseHere++;
    }
    let lead = null;
    if (trace.eventTime != null) {
      events++;
      const hit = kept.find((t) => t >= trace.eventTime - HORIZON && t <= trace.eventTime);
      if (hit != null) { detected++; lead = trace.eventTime - hit; leads.push(lead); }
    }
    const missed = trace.eventTime != null && lead == null ? 1 : 0;
    const cost = falseHere * 1 + missed * 10 +
      (lead != null ? Math.max(0, (30 - lead) / 30) * 2 : 0);
    falseAlerts += falseHere;
    perTrace.push({ family: trace.family, eventTime: trace.eventTime,
      alerts: kept, falseAlerts: falseHere, lead, missed, cost });
  }
  leads.sort((a, b) => a - b);
  const quantile = (q) => leads.length
    ? leads[Math.min(leads.length - 1, Math.floor(q * leads.length))] : null;
  const hours = traces.length * DURATION / 3600;
  return {
    traces: traces.length, events, detected,
    recall: events ? detected / events : null,
    missed: events - detected,
    falseAlerts, falseAlertsPerHour: falseAlerts / hours,
    medianLeadSec: quantile(0.5), p10LeadSec: quantile(0.1),
    meanRegret: perTrace.reduce((s, x) => s + x.cost, 0) / traces.length,
    perTrace
  };
}

function rulesAlerts(trace) {
  const out = [];
  for (let t = 0; t < DURATION; t++) {
    const e = eventOccurred(trace.snaps[t]);
    if (TYPES.some((x) => e[x])) out.push(t);
  }
  return out;
}

function ewmaAlerts(trace, alpha = 0.08, limitScale = 1) {
  const out = [];
  const state = { memory: null, dependency: null, saturation: null };
  const limits = { memory: 0.78 * limitScale, dependency: 0.92 * limitScale,
    saturation: 0.92 * limitScale };
  for (let t = 0; t < DURATION; t++) {
    const r = riskSignals(trace.snaps[t]);
    let alert = false;
    for (const type of TYPES) {
      state[type] = state[type] == null ? r[type]
        : (1 - alpha) * state[type] + alpha * r[type];
      if (state[type] >= limits[type]) alert = true;
    }
    if (alert) out.push(t);
  }
  return out;
}

function predictorAlerts(trace, weights, platt, threshold, persistenceSec = 1) {
  const p = new ShadowPredictor({ horizonSec: HORIZON, weights, platt, alertThreshold: threshold });
  const out = [];
  let consecutive = 0;
  for (let t = 0; t < DURATION; t++) {
    const o = p.observe(trace.snaps[t], t);
    consecutive = o.alerts.length ? consecutive + 1 : 0;
    if (consecutive >= persistenceSec) out.push(t);
  }
  return out;
}

function bootstrapDiff(a, b, seed = 424242) {
  const r = rng(seed);
  const diffs = a.perTrace.map((x, i) => x.cost - b.perTrace[i].cost);
  const means = [];
  for (let i = 0; i < 2000; i++) {
    let s = 0;
    for (let j = 0; j < diffs.length; j++) s += diffs[Math.floor(r() * diffs.length)];
    means.push(s / diffs.length);
  }
  means.sort((x, y) => x - y);
  return { mean: diffs.reduce((s, x) => s + x, 0) / diffs.length,
    ci95: [means[Math.floor(0.025 * means.length)], means[Math.floor(0.975 * means.length)]] };
}

const started = Date.now();
const train = makeSplit("train", 30, 11000000);
const validation = makeSplit("validation", 15, 22000000);
const test = makeSplit("test", 30, 44000000); // v2 seeds; v1 test not reused

const trainSamples = collectTrainingSamples(train);
const weights = {};
for (const type of TYPES) {
  weights[type] = trainLogistic(trainSamples[type], { epochs: 160, learningRate: 0.2 });
}
const plattSamples = collectPlattSamples(validation, weights);
const platt = {};
for (const type of TYPES) platt[type] = fitPlatt(plattSamples[type]);

// Secondary threshold tuned on validation only.
let tunedThreshold = 0.5, tunedCost = Infinity;
for (let th = 0.1; th <= 0.901; th += 0.05) {
  const res = evaluatePolicy(validation, (tr) => predictorAlerts(tr, weights, platt, th));
  if (res.meanRegret < tunedCost) { tunedCost = res.meanRegret; tunedThreshold = Number(th.toFixed(2)); }
}

// V2: persistence and EWMA parameters selected on validation only.
let persistenceSec = 1, persistenceCost = Infinity;
for (const k of [1, 3, 5, 10, 15]) {
  const res = evaluatePolicy(validation, (tr) => predictorAlerts(tr, weights, platt, 0.5, k));
  if (res.meanRegret < persistenceCost) { persistenceCost = res.meanRegret; persistenceSec = k; }
}
let ewmaAlpha = 0.08, ewmaLimitScale = 1, ewmaCost = Infinity;
for (const alpha of [0.05, 0.1, 0.2, 0.3]) {
  for (const scale of [0.8, 0.85, 0.9, 0.95, 1]) {
    const res = evaluatePolicy(validation, (tr) => ewmaAlerts(tr, alpha, scale));
    if (res.meanRegret < ewmaCost) {
      ewmaCost = res.meanRegret; ewmaAlpha = alpha; ewmaLimitScale = scale;
    }
  }
}

const rules = evaluatePolicy(test, rulesAlerts);
const ewma = evaluatePolicy(test, (tr) => ewmaAlerts(tr, ewmaAlpha, ewmaLimitScale));
const predictor = evaluatePolicy(test,
  (tr) => predictorAlerts(tr, weights, platt, 0.5, persistenceSec));
const predictorTuned = evaluatePolicy(test,
  (tr) => predictorAlerts(tr, weights, platt, tunedThreshold, persistenceSec));

// Calibration on test, every 5 seconds, any-event label.
const calib = [];
for (const trace of test) {
  const p = new ShadowPredictor({ horizonSec: HORIZON, weights, platt });
  for (let t = 0; t < DURATION; t++) {
    if (trace.eventTime != null && t > trace.eventTime) break;
    const out = p.observe(trace.snaps[t], t);
    if (t < 10 || t % 5 !== 0) continue;
    const label = trace.eventTime != null && trace.eventTime > t &&
      trace.eventTime <= t + HORIZON ? 1 : 0;
    calib.push({ probability: out.maxProbability, label });
  }
}
const baseRate = calib.reduce((s, x) => s + x.label, 0) / calib.length;
const calibration = {
  samples: calib.length, baseRate,
  brier: brierScore(calib),
  baseRateBrier: brierScore(calib.map((x) => ({ probability: baseRate, label: x.label }))),
  ece: expectedCalibrationError(calib)
};

const diffEwma = bootstrapDiff(predictor, ewma);
const diffRules = bootstrapDiff(predictor, rules);
const acceptance = {
  regretBelowBoth: predictor.meanRegret < rules.meanRegret && predictor.meanRegret < ewma.meanRegret,
  ciExcludesZeroVsEwma: diffEwma.ci95[1] < 0,
  falseAlertsWithin25PctOfEwma: predictor.falseAlertsPerHour <= ewma.falseAlertsPerHour * 1.25,
  medianLeadAtLeast10: (predictor.medianLeadSec ?? 0) >= 10,
  brierBelowBaseRate: calibration.brier < calibration.baseRateBrier
};
acceptance.pass = Object.values(acceptance).every(Boolean);

const strip = ({ perTrace, ...rest }) => rest;
const byFamily = {};
for (const family of FAMILIES) {
  const idx = test.map((t, i) => [t, i]).filter(([t]) => t.family === family).map(([, i]) => i);
  const agg = (res) => ({
    meanRegret: idx.reduce((s, i) => s + res.perTrace[i].cost, 0) / idx.length,
    falseAlerts: idx.reduce((s, i) => s + res.perTrace[i].falseAlerts, 0),
    missed: idx.reduce((s, i) => s + res.perTrace[i].missed, 0)
  });
  byFamily[family] = { rules: agg(rules), ewma: agg(ewma), predictor: agg(predictor) };
}

const result = {
  generatedAt: new Date().toISOString(),
  protocol: "benchmark/PREDICTION_PROTOCOL.md",
  synthetic: true, shadowOnly: true, actionsExecuted: 0,
  durationSec: (Date.now() - started) / 1000,
  splits: { trainTraces: train.length, validationTraces: validation.length, testTraces: test.length },
  weights, platt, tunedThreshold, persistenceSec, ewmaAlpha, ewmaLimitScale,
  iteration: 2, v1Preserved: "benchmark/results/prediction-shadow-v1.json",
  test: { rules: strip(rules), ewma: strip(ewma),
    predictor: strip(predictor), predictorTuned: strip(predictorTuned) },
  byFamily, calibration,
  regretDiffPredictorMinusEwma: diffEwma,
  regretDiffPredictorMinusRules: diffRules,
  acceptance
};
writeFileSync(new URL("./results/prediction-shadow.json", import.meta.url),
  JSON.stringify(result, null, 2) + "\n");

const f = (v, d = 3) => v == null ? "n/a" : Number(v).toFixed(d);
const md = `# Shadow prediction results

Generated ${result.generatedAt}. Synthetic slow-degradation traces only;
shadow mode, zero actions executed. Protocol: \`PREDICTION_PROTOCOL.md\`.
Train ${train.length} traces, validation ${validation.length}, test ${test.length}
(held-out seeds, shifted parameter ranges).

| Policy | Mean regret | False alerts/hour | Recall | Median lead (s) | p10 lead (s) |
|---|---:|---:|---:|---:|---:|
| Rules | ${f(rules.meanRegret)} | ${f(rules.falseAlertsPerHour, 2)} | ${f(rules.recall)} | ${f(rules.medianLeadSec, 0)} | ${f(rules.p10LeadSec, 0)} |
| EWMA (validation alpha ${ewmaAlpha}, limit scale ${ewmaLimitScale}) | ${f(ewma.meanRegret)} | ${f(ewma.falseAlertsPerHour, 2)} | ${f(ewma.recall)} | ${f(ewma.medianLeadSec, 0)} | ${f(ewma.p10LeadSec, 0)} |
| Predictor p>=0.50, persistence ${persistenceSec}s (validation) | ${f(predictor.meanRegret)} | ${f(predictor.falseAlertsPerHour, 2)} | ${f(predictor.recall)} | ${f(predictor.medianLeadSec, 0)} | ${f(predictor.p10LeadSec, 0)} |
| Predictor tuned ${tunedThreshold} (validation) | ${f(predictorTuned.meanRegret)} | ${f(predictorTuned.falseAlertsPerHour, 2)} | ${f(predictorTuned.recall)} | ${f(predictorTuned.medianLeadSec, 0)} | ${f(predictorTuned.p10LeadSec, 0)} |

Regret difference predictor minus EWMA: ${f(diffEwma.mean)} (95% paired
bootstrap CI ${f(diffEwma.ci95[0])} to ${f(diffEwma.ci95[1])}).
Predictor minus rules: ${f(diffRules.mean)} (CI ${f(diffRules.ci95[0])} to
${f(diffRules.ci95[1])}).

Calibration (test, ${calibration.samples} samples): base rate ${f(calibration.baseRate)},
Brier ${f(calibration.brier)} vs base-rate Brier ${f(calibration.baseRateBrier)},
ECE ${f(calibration.ece)}.

Acceptance (fixed before test): **${acceptance.pass ? "PASS" : "FAIL"}**
${Object.entries(acceptance).filter(([k]) => k !== "pass")
  .map(([k, v]) => `- ${k}: ${v ? "pass" : "FAIL"}`).join("\n")}

${acceptance.pass
  ? "Promising on synthetic traces only. This does not authorize automatic action; next gate is shadow observation on a real service."
  : "Negative result: predictor stays unintegrated and rules remain default."}
`;
writeFileSync(new URL("./results/prediction-shadow.md", import.meta.url), md);
console.log(md);
