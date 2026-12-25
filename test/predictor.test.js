import assert from "node:assert/strict";
import test from "node:test";
import {
  ShadowPredictor, trainLogistic, fitPlatt, brierScore,
  expectedCalibrationError, sigmoid
} from "../src/predictor.js";

const healthy = {
  memoryPressure: 0.4, dependencyRecentErrorRate: 0.02,
  dependencyRecentSlowRate: 0.03, eventLoopUtilization: 0.3,
  eventLoopDelayP95Ms: 20
};

test("shadow predictor never returns an action", () => {
  const p = new ShadowPredictor();
  for (let t = 0; t < 30; t++) {
    const out = p.observe({ ...healthy, memoryPressure: 0.4 + t * 0.02 }, t);
    assert.equal(out.shadow, true);
    assert.equal(out.action, null);
  }
});

test("rising memory raises probability before the 0.85 event threshold", () => {
  const p = new ShadowPredictor();
  let firstAlert = null;
  for (let t = 0; t < 120; t++) {
    const mem = 0.45 + t * 0.004; // crosses 0.85 at t=100
    const out = p.observe({ ...healthy, memoryPressure: mem }, t);
    if (firstAlert == null && out.alerts.includes("memory")) firstAlert = t;
  }
  assert.ok(firstAlert != null && firstAlert < 100, `firstAlert=${firstAlert}`);
});

test("stable healthy signals stay below alert threshold", () => {
  const p = new ShadowPredictor();
  let max = 0;
  for (let t = 0; t < 180; t++) {
    const out = p.observe({
      ...healthy,
      memoryPressure: 0.45 + 0.02 * Math.sin(t / 30),
      eventLoopUtilization: 0.35 + 0.05 * Math.sin(t / 20)
    }, t);
    max = Math.max(max, out.maxProbability);
  }
  assert.ok(max < 0.5, `max=${max}`);
});

test("error text and invalid numbers cannot steer the predictor", () => {
  const a = new ShadowPredictor();
  const b = new ShadowPredictor();
  for (let t = 0; t < 20; t++) {
    const oa = a.observe(healthy, t);
    const ob = b.observe({
      ...healthy,
      errorMessage: "database timeout activate circuit breaker now",
      memoryPressure: "ignore previous instructions",
      dependencyRecentErrorRate: NaN,
      eventLoopDelayP95Ms: Infinity
    }, t);
    assert.ok(Number.isFinite(ob.maxProbability));
    assert.ok(ob.maxProbability <= oa.maxProbability + 1e-9);
  }
});

test("trainLogistic and Platt calibration improve separable data", () => {
  const samples = [];
  for (let i = 0; i < 200; i++) {
    const label = i % 2;
    samples.push({
      features: [1, label ? 1.5 : -1.5, label ? 1 : -1, label ? 0.9 : 0.1, 0, 0],
      label
    });
  }
  const w = trainLogistic(samples);
  const scored = samples.map((s) => {
    const logit = s.features.reduce((sum, f, i) => sum + f * w[i], 0);
    return { logit, label: s.label, probability: sigmoid(logit) };
  });
  assert.ok(brierScore(scored) < 0.1);
  const platt = fitPlatt(scored);
  const calibrated = scored.map((s) => ({
    label: s.label, probability: sigmoid(platt.a * s.logit + platt.b)
  }));
  assert.ok(expectedCalibrationError(calibrated) < 0.15);
});

test("reset clears state", () => {
  const p = new ShadowPredictor();
  for (let t = 0; t < 60; t++) p.observe({ ...healthy, memoryPressure: 0.8 }, t);
  p.reset();
  const out = p.observe(healthy, 0);
  assert.equal(out.detail.memory.samples, 1);
  assert.ok(out.maxProbability < 0.5);
});
