import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Sensor } from "../src/sensor.js";
import { Monitor } from "../src/monitor.js";
import { DecisionLog } from "../src/decision-log.js";
import { ControlPlane, AiCommand, ControlState } from "../src/control-plane.js";
import { createHealerMiddleware } from "../src/middleware.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("sensor stream is hard-capped; stats stay correct at the cap", () => {
  const s = new Sensor({ dependencyMaxSamples: 100 });
  for (let i = 0; i < 1000; i++) s.recordDependency({ ok: i >= 900, latencyMs: 500 });
  const st = s.dependencyStats();
  assert.equal(st.dependencySamples, 100);
  assert.equal(st.dependencyErrorRate, 0); // only last 100 retained, all ok
  assert.equal(st.dependencyRecentSamples, 30);
  assert.equal(st.dependencyRecentSlowRate, 1);
  s.dispose();
});

test("sensor invalid numeric options fall back instead of disabling pruning", () => {
  const s = new Sensor({
    dependencyWindowMs: NaN, dependencySlowMs: "x",
    dependencyRecentSamples: NaN, dependencyMaxSamples: NaN
  });
  assert.equal(s.dependencyWindowMs, 60_000);
  assert.equal(s.dependencySlowMs, 400);
  assert.equal(s.dependencyRecentSamples, 30);
  assert.equal(s.dependencyMaxSamples, 5_000);
  s.dispose();
});

test("monitor invalid interval/thresholds cannot busy-loop or disable signals", () => {
  const s = new Sensor({});
  const m = new Monitor({
    sensor: s, intervalMs: NaN, cooldownMs: NaN,
    thresholds: { memoryHigh: NaN, bogusKey: 1, delayHighMs: 123 },
    onSignal: () => {}
  });
  assert.equal(m.intervalMs, 1000);
  assert.equal(m.cooldownMs, 15_000);
  assert.equal(m.t.memoryHigh, 0.8);
  assert.equal(m.t.delayHighMs, 123);
  assert.equal("bogusKey" in m.t, false);
  s.dispose();
});

test("decision log capacity NaN stays bounded and seq cannot be forged", () => {
  const log = new DecisionLog({ capacity: NaN });
  for (let i = 0; i < 600; i++) log.record({ source: "rules", seq: 9999 });
  assert.equal(log.all().length, 500);
  assert.equal(log.all().at(-1).seq, 600);
});

test("disposed control plane does not resurrect", async () => {
  const cp = new ControlPlane({ recoveryTimeout: 30 });
  cp.dispose();
  cp.applyCommand(AiCommand.ACTIVATE_CIRCUIT_BREAKER);
  assert.equal(cp.state, ControlState.CLOSED);
  await sleep(50);
  assert.equal(cp.state, ControlState.CLOSED);
});

test("stale probe result cannot settle the current probe", async () => {
  const cp = new ControlPlane({ recoveryTimeout: 30, probeTimeoutMs: 30 });
  cp.applyCommand(AiCommand.ACTIVATE_CIRCUIT_BREAKER);
  await sleep(50);
  assert.equal(cp.state, ControlState.HALF_OPEN);
  assert.equal(cp.tryAcquireProbe(), true);
  const staleToken = cp.probeToken;
  await sleep(50); // probe times out, circuit reopens
  assert.equal(cp.state, ControlState.OPEN);
  await sleep(50); // half-open again
  assert.equal(cp.state, ControlState.HALF_OPEN);
  assert.equal(cp.tryAcquireProbe(), true);
  cp.recordProbeResult(true, staleToken); // late success from dead probe
  assert.equal(cp.state, ControlState.HALF_OPEN); // ignored
  cp.recordProbeResult(true, cp.probeToken);
  assert.equal(cp.state, ControlState.CLOSED);
  cp.dispose();
});

test("throwing isHealthy reopens instead of crashing the process", async () => {
  const cp = new ControlPlane({ recoveryTimeout: 30 });
  const mw = createHealerMiddleware(cp, {
    isHealthy: () => { throw new Error("user bug"); }
  });
  cp.applyCommand(AiCommand.ACTIVATE_CIRCUIT_BREAKER);
  await sleep(50);
  const res = new EventEmitter();
  res.statusCode = 200; res.writableEnded = true;
  res.setHeader = () => {}; res.end = () => {};
  mw({}, res, () => {});
  res.emit("finish");
  assert.equal(cp.state, ControlState.OPEN);
  cp.dispose();
});
