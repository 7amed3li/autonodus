import { EventEmitter } from "node:events";

export const ControlState = Object.freeze({
  CLOSED: "CLOSED", OPEN: "OPEN", HALF_OPEN: "HALF_OPEN"
});

export const AiCommand = Object.freeze({
  NORMAL_MODE: "NORMAL_MODE",
  ACTIVATE_CIRCUIT_BREAKER: "ACTIVATE_CIRCUIT_BREAKER",
  ACTIVATE_THROTTLE: "ACTIVATE_THROTTLE",
  USE_CACHE_ONLY: "USE_CACHE_ONLY"
});

const num = (v, d, min) => (Number.isFinite(v) ? Math.max(min, v) : d);

/**
 * Circuit breaker + time-boxed mitigation modes.
 * Fixes vs 1.0.1: THROTTLE/CACHE_ONLY expire via TTL and auto-revert,
 * NORMAL_MODE closes an open circuit, probe lock has a timeout,
 * Retry-After reflects remaining time, dispose() clears all timers.
 */
export class ControlPlane extends EventEmitter {
  constructor(config = {}) {
    super();
    this.state = ControlState.CLOSED;
    this.mode = AiCommand.NORMAL_MODE;
    this.recoveryTimeout = num(config.recoveryTimeout, 30_000, 10);
    this.modeTtlMs = num(config.modeTtlMs, 60_000, 10);
    this.probeTimeoutMs = num(config.probeTimeoutMs, 10_000, 10);
    this.onStateChange = typeof config.onStateChange === "function" ? config.onStateChange : null;
    this.recoveryTimer = null;
    this.modeTimer = null;
    this.probeTimer = null;
    this.isProbeLocked = false;
    this.probeToken = 0;
    this.openedAt = null;
    this.modeExpiresAt = null;
    this.disposed = false;
  }

  getSnapshot() {
    return {
      state: this.state,
      mode: this.mode,
      isProbeLocked: this.isProbeLocked,
      retryAfterMs: this.state === ControlState.OPEN && this.openedAt
        ? Math.max(0, this.recoveryTimeout - (Date.now() - this.openedAt)) : 0,
      modeExpiresAt: this.modeExpiresAt
    };
  }

  applyCommand(command, { ttlMs } = {}) {
    if (this.disposed) return this.getSnapshot();
    if (!Object.values(AiCommand).includes(command)) {
      throw new TypeError(`Unsupported AI command: ${String(command)}`);
    }
    switch (command) {
      case AiCommand.ACTIVATE_CIRCUIT_BREAKER:
        this.#setMode(AiCommand.NORMAL_MODE, null);
        this.transitionTo(ControlState.OPEN);
        break;
      case AiCommand.ACTIVATE_THROTTLE:
      case AiCommand.USE_CACHE_ONLY:
        this.#setMode(command, num(ttlMs, this.modeTtlMs, 10));
        break;
      case AiCommand.NORMAL_MODE:
      default:
        this.#setMode(AiCommand.NORMAL_MODE, null);
        if (this.state !== ControlState.CLOSED) this.transitionTo(ControlState.CLOSED);
        break;
    }
    return this.getSnapshot();
  }

  #setMode(mode, ttlMs) {
    const previous = this.mode;
    this.mode = mode;
    if (this.modeTimer) { clearTimeout(this.modeTimer); this.modeTimer = null; }
    this.modeExpiresAt = ttlMs ? Date.now() + ttlMs : null;
    if (ttlMs && !this.disposed) {
      this.modeTimer = setTimeout(() => {
        this.modeTimer = null;
        this.modeExpiresAt = null;
        const prev = this.mode;
        this.mode = AiCommand.NORMAL_MODE;
        this.emit("modeExpired", { from: prev, to: this.mode });
      }, ttlMs);
      this.modeTimer.unref?.();
    }
    if (previous !== mode) this.emit("modeChange", { from: previous, to: mode, ttlMs });
  }

  tryAcquireProbe() {
    if (this.disposed || this.state !== ControlState.HALF_OPEN || this.isProbeLocked) return false;
    this.isProbeLocked = true;
    this.probeToken++;
    // A hung probe must not lock the circuit forever.
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.state === ControlState.HALF_OPEN && this.isProbeLocked) {
        this.isProbeLocked = false;
        this.emit("probeTimeout", {});
        this.transitionTo(ControlState.OPEN);
      }
    }, this.probeTimeoutMs);
    this.probeTimer.unref?.();
    return true;
  }

  recordProbeResult(success, token = null) {
    if (this.disposed || this.state !== ControlState.HALF_OPEN) return this.getSnapshot();
    // A stale probe (timed out, circuit reopened and half-opened again)
    // must not settle the current probe with its late result.
    if (token != null && token !== this.probeToken) return this.getSnapshot();
    this.isProbeLocked = false;
    if (this.probeTimer) { clearTimeout(this.probeTimer); this.probeTimer = null; }
    this.transitionTo(success ? ControlState.CLOSED : ControlState.OPEN);
    return this.getSnapshot();
  }

  transitionTo(nextState) {
    if (this.disposed) return;
    if (!Object.values(ControlState).includes(nextState)) {
      throw new TypeError(`Unsupported control state: ${String(nextState)}`);
    }
    // Re-applying OPEN must not extend recovery: repeated breaker
    // commands (or repeated attacks) cannot keep the service closed
    // indefinitely by resetting the clock.
    if (nextState === this.state) return;
    const previousState = this.state;
    this.state = nextState;
    if (this.recoveryTimer) { clearTimeout(this.recoveryTimer); this.recoveryTimer = null; }
    if (this.probeTimer) { clearTimeout(this.probeTimer); this.probeTimer = null; }
    this.isProbeLocked = false;
    this.openedAt = nextState === ControlState.OPEN ? Date.now() : null;
    if (nextState === ControlState.OPEN) this.#scheduleHalfOpen();
    this.emit("stateChange", { from: previousState, to: this.state });
    if (this.onStateChange) {
      try { this.onStateChange(this.state, previousState); }
      catch (e) { console.warn("[autonodus] onStateChange callback failed.", e); }
    }
  }

  #scheduleHalfOpen() {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.openedAt = Date.now();
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (!this.disposed) this.transitionTo(ControlState.HALF_OPEN);
    }, this.recoveryTimeout);
    this.recoveryTimer.unref?.();
  }

  dispose() {
    this.disposed = true;
    for (const k of ["recoveryTimer", "modeTimer", "probeTimer"]) {
      if (this[k]) { clearTimeout(this[k]); this[k] = null; }
    }
    this.removeAllListeners();
  }
}
