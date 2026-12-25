import { test } from "node:test";
import assert from "node:assert/strict";
import { ControlPlane, AiCommand, ControlState } from "../src/control-plane.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("THROTTLE expires via TTL and auto-reverts", async () => {
  const cp = new ControlPlane({ modeTtlMs: 40 });
  cp.applyCommand(AiCommand.ACTIVATE_THROTTLE);
  assert.equal(cp.mode, AiCommand.ACTIVATE_THROTTLE);
  await sleep(70);
  assert.equal(cp.mode, AiCommand.NORMAL_MODE);
  cp.dispose();
});

test("CACHE_ONLY expires via TTL", async () => {
  const cp = new ControlPlane({ modeTtlMs: 40 });
  cp.applyCommand(AiCommand.USE_CACHE_ONLY);
  await sleep(70);
  assert.equal(cp.mode, AiCommand.NORMAL_MODE);
  cp.dispose();
});

test("NORMAL_MODE closes an open circuit (1.0.1 bug)", () => {
  const cp = new ControlPlane({ recoveryTimeout: 60_000 });
  cp.applyCommand(AiCommand.ACTIVATE_CIRCUIT_BREAKER);
  assert.equal(cp.state, ControlState.OPEN);
  cp.applyCommand(AiCommand.NORMAL_MODE);
  assert.equal(cp.state, ControlState.CLOSED);
  cp.dispose();
});

test("OPEN -> HALF_OPEN after recoveryTimeout, probe success closes", async () => {
  const cp = new ControlPlane({ recoveryTimeout: 40 });
  cp.applyCommand(AiCommand.ACTIVATE_CIRCUIT_BREAKER);
  assert.ok(cp.getSnapshot().retryAfterMs > 0);
  await sleep(70);
  assert.equal(cp.state, ControlState.HALF_OPEN);
  assert.equal(cp.tryAcquireProbe(), true);
  assert.equal(cp.tryAcquireProbe(), false);
  cp.recordProbeResult(true);
  assert.equal(cp.state, ControlState.CLOSED);
  cp.dispose();
});

test("hung probe times out and reopens instead of locking forever", async () => {
  const cp = new ControlPlane({ recoveryTimeout: 30, probeTimeoutMs: 40 });
  cp.applyCommand(AiCommand.ACTIVATE_CIRCUIT_BREAKER);
  await sleep(50);
  assert.equal(cp.state, ControlState.HALF_OPEN);
  assert.equal(cp.tryAcquireProbe(), true);
  await sleep(70);
  assert.equal(cp.state, ControlState.OPEN);
  assert.equal(cp.isProbeLocked, false);
  cp.dispose();
});

test("probe failure reopens", async () => {
  const cp = new ControlPlane({ recoveryTimeout: 30 });
  cp.applyCommand(AiCommand.ACTIVATE_CIRCUIT_BREAKER);
  await sleep(50);
  cp.tryAcquireProbe();
  cp.recordProbeResult(false);
  assert.equal(cp.state, ControlState.OPEN);
  cp.dispose();
});

test("invalid command throws; dispose clears timers", async () => {
  const cp = new ControlPlane({ recoveryTimeout: 40, modeTtlMs: 40 });
  assert.throws(() => cp.applyCommand("DROP_TABLE"), TypeError);
  cp.applyCommand(AiCommand.ACTIVATE_CIRCUIT_BREAKER);
  cp.dispose();
  await sleep(70);
  assert.equal(cp.state, ControlState.OPEN); // timer cleared, no transition
});
