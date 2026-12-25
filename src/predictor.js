/**
 * Shadow-only failure prediction.
 *
 * This module deliberately has no control-plane reference and returns
 * `action: null` on every observation. It estimates the probability of a
 * defined event within a fixed horizon from measured numeric signals only:
 * Holt level/trend (time to threshold), EWMA of forecast residuals, and
 * positive CUSUM on residuals feed a small logistic model per event type.
 *
 * Default weights are a prior for shadow observation, not a production
 * claim. `trainLogistic` + `fitPlatt` exist so weights and calibration are
 * fitted on separated training/validation data and measured on held-out
 * data before any integration decision (see benchmark/PREDICTION_PROTOCOL.md).
 */

export const PREDICTOR_VERSION = "shadow-1";
export const PREDICTION_EVENTS = Object.freeze({
  memory: Object.freeze({ threshold: 0.85, scale: 0.15 }),
  dependency: Object.freeze({ threshold: 1, scale: 0.35 }),
  saturation: Object.freeze({ threshold: 1, scale: 0.35 })
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);
export const sigmoid = (z) => 1 / (1 + Math.exp(-clamp(z, -35, 35)));

/** Normalized risk value per event type from measured numbers only. */
export function riskSignals(snapshot = {}) {
  const memory = clamp(num(snapshot.memoryPressure), 0, 2);
  const dependency = clamp(Math.max(
    num(snapshot.dependencyRecentErrorRate) / 0.65,
    num(snapshot.dependencyRecentSlowRate) / 0.65
  ), 0, 2);
  const saturation = clamp(Math.max(
    num(snapshot.eventLoopUtilization) / 0.90,
    num(snapshot.eventLoopDelayP95Ms) / 250
  ), 0, 2);
  return { memory, dependency, saturation };
}

export function eventOccurred(snapshot = {}) {
  const r = riskSignals(snapshot);
  return {
    memory: r.memory >= PREDICTION_EVENTS.memory.threshold,
    dependency: r.dependency >= PREDICTION_EVENTS.dependency.threshold,
    saturation: r.saturation >= PREDICTION_EVENTS.saturation.threshold
  };
}

const DEFAULT_WEIGHTS = Object.freeze([-2.4, 2.0, 1.1, 1.8, 0.7, 0.6]);

class SignalState {
  constructor() {
    this.level = null;
    this.trend = 0; // per second
    this.residualEwma = 0;
    this.cusum = 0;
    this.lastT = null;
    this.samples = 0;
  }
}

export class ShadowPredictor {
  constructor({
    horizonSec = 60,
    alertThreshold = 0.5,
    weights = null,
    platt = null,
    holtAlpha = 0.25,
    holtBeta = 0.08
  } = {}) {
    this.horizonSec = clamp(num(horizonSec, 60), 1, 3600);
    this.alertThreshold = clamp(num(alertThreshold, 0.5), 0.01, 0.99);
    this.weights = {};
    this.platt = {};
    for (const type of Object.keys(PREDICTION_EVENTS)) {
      const w = weights?.[type];
      this.weights[type] = Array.isArray(w) && w.length === 6 && w.every(Number.isFinite)
        ? [...w] : [...DEFAULT_WEIGHTS];
      const p = platt?.[type];
      this.platt[type] = p && Number.isFinite(p.a) && Number.isFinite(p.b)
        ? { a: p.a, b: p.b } : { a: 1, b: 0 };
    }
    this.holtAlpha = clamp(num(holtAlpha, 0.25), 0.01, 0.95);
    this.holtBeta = clamp(num(holtBeta, 0.08), 0.001, 0.95);
    this.state = Object.fromEntries(
      Object.keys(PREDICTION_EVENTS).map((t) => [t, new SignalState()]));
    this.observations = 0;
  }

  reset() {
    for (const t of Object.keys(this.state)) this.state[t] = new SignalState();
    this.observations = 0;
  }

  #features(type, value, tSec) {
    const { threshold, scale } = PREDICTION_EVENTS[type];
    const s = this.state[type];
    const dt = s.lastT == null ? 1 : clamp(tSec - s.lastT, 0.001, 60);
    if (s.level == null) {
      s.level = value;
      s.trend = 0;
    } else {
      const forecast = s.level + s.trend * dt;
      const residual = value - forecast;
      s.residualEwma = 0.8 * s.residualEwma + 0.2 * residual;
      s.cusum = Math.max(0, s.cusum + residual / scale - 0.05);
      const prevLevel = s.level;
      s.level = this.holtAlpha * value + (1 - this.holtAlpha) * forecast;
      const instTrend = (s.level - prevLevel) / dt;
      s.trend = this.holtBeta * instTrend + (1 - this.holtBeta) * s.trend;
    }
    s.lastT = tSec;
    s.samples++;
    const timeToThresholdSec = s.level >= threshold ? 0
      : s.trend > 1e-9 ? (threshold - s.level) / s.trend : Infinity;
    const features = [
      1,
      clamp((s.level - threshold) / scale, -4, 4),
      clamp((s.trend * this.horizonSec) / scale, -4, 4),
      Number.isFinite(timeToThresholdSec)
        ? Math.exp(-timeToThresholdSec / this.horizonSec) : 0,
      clamp(s.residualEwma / scale, -4, 4),
      clamp(s.cusum, 0, 6)
    ];
    return { features, level: s.level, trendPerSec: s.trend, timeToThresholdSec,
      residualEwma: s.residualEwma, cusum: s.cusum, samples: s.samples };
  }

  /**
   * Observe one numeric snapshot. `tSec` is seconds on any monotonic clock;
   * defaults to one observation per second.
   */
  observe(snapshot = {}, tSec = this.observations) {
    const risks = riskSignals(snapshot);
    const probabilities = {};
    const detail = {};
    for (const type of Object.keys(PREDICTION_EVENTS)) {
      const d = this.#features(type, risks[type], num(tSec, this.observations));
      const w = this.weights[type];
      const logit = d.features.reduce((sum, f, i) => sum + f * w[i], 0);
      const raw = sigmoid(logit);
      const { a, b } = this.platt[type];
      probabilities[type] = sigmoid(a * logit + b);
      detail[type] = { ...d, risk: risks[type], rawProbability: raw };
    }
    this.observations++;
    const alerts = Object.keys(probabilities)
      .filter((t) => probabilities[t] >= this.alertThreshold);
    return {
      shadow: true,
      action: null,
      modelVersion: PREDICTOR_VERSION,
      horizonSec: this.horizonSec,
      probabilities,
      maxProbability: Math.max(...Object.values(probabilities)),
      alerts,
      detail
    };
  }
}

/** Fit logistic weights by full-batch gradient descent with L2 shrinkage. */
export function trainLogistic(samples, {
  epochs = 300, learningRate = 0.15, l2 = 0.01, init = DEFAULT_WEIGHTS
} = {}) {
  const w = [...init];
  if (!samples.length) return w;
  for (let epoch = 0; epoch < epochs; epoch++) {
    const grad = new Array(w.length).fill(0);
    for (const { features, label } of samples) {
      const p = sigmoid(features.reduce((s, f, i) => s + f * w[i], 0));
      for (let i = 0; i < w.length; i++) grad[i] += (p - label) * features[i];
    }
    for (let i = 0; i < w.length; i++) {
      grad[i] = grad[i] / samples.length + (i === 0 ? 0 : l2 * w[i]);
      w[i] -= learningRate * grad[i];
    }
  }
  return w;
}

/** Fit Platt scaling p = sigmoid(a*logit + b) on validation samples. */
export function fitPlatt(samples, { epochs = 300, learningRate = 0.1 } = {}) {
  let a = 1, b = 0;
  if (!samples.length) return { a, b };
  for (let epoch = 0; epoch < epochs; epoch++) {
    let ga = 0, gb = 0;
    for (const { logit, label } of samples) {
      const p = sigmoid(a * logit + b);
      ga += (p - label) * logit;
      gb += p - label;
    }
    a -= learningRate * (ga / samples.length + 0.001 * (a - 1));
    b -= learningRate * (gb / samples.length);
  }
  return { a: clamp(a, 0.05, 5), b: clamp(b, -8, 8) };
}

export function brierScore(samples) {
  if (!samples.length) return null;
  return samples.reduce((s, x) => s + (x.probability - x.label) ** 2, 0) / samples.length;
}

export function expectedCalibrationError(samples, bins = 10) {
  if (!samples.length) return null;
  const buckets = Array.from({ length: bins }, () => ({ n: 0, p: 0, y: 0 }));
  for (const x of samples) {
    const i = Math.min(bins - 1, Math.floor(clamp(x.probability, 0, 1) * bins));
    buckets[i].n++; buckets[i].p += x.probability; buckets[i].y += x.label;
  }
  return buckets.reduce((s, bk) => bk.n
    ? s + (bk.n / samples.length) * Math.abs(bk.p / bk.n - bk.y / bk.n) : s, 0);
}
