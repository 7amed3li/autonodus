/**
 * Proactive monitor: periodic lightweight checks with hysteresis and
 * per-signal cooldown, so protection does not wait for a crash.
 *
 * Signals: memory pressure vs budget, dependency error/slow rates
 * (long window and recent slice), event-loop utilization/delay.
 * Dependency is checked before event-loop: cache-only also sheds
 * event-loop work, while throttle punishes legitimate clients, so when
 * both are present the dependency decision should win.
 *
 * A fired signal disarms until it cools below its low threshold, but
 * escalation re-fires: if the signal worsens materially past the value
 * it fired at (e.g. memory 0.80 throttle band -> 0.87 breaker band),
 * the monitor fires again instead of staying disarmed while pressure
 * climbs. Cooldown is per signal, so a memory firing cannot block a
 * dependency firing a tick later.
 *
 * Event-loop utilization needs confirmation: the first snapshot after
 * construction measures a window that includes synchronous startup
 * work, so ELU reads 1.0 on a healthy process (benchmark 2026-12-24:
 * two warmup throttles at ELU 1.0 with delay p95 0.001/118.8 ms and
 * zero dependency samples). Confirmation ticks alone were not enough:
 * a rerun still throttled at -977 ms with ELU 0.939 / delay 112.5 ms
 * because startup saturation persisted across two 100 ms windows. So
 * an ELU-only crossing must also wait out eventLoopWarmupMs after
 * monitor start and persist for eventLoopConfirmTicks consecutive
 * ticks; a delay p95 at/above delayHighMs is corroborated harm and
 * fires immediately, so real blocking protection is not delayed.
 */
export class Monitor {
  constructor({ sensor, intervalMs = 1000, thresholds = {}, cooldownMs = 15_000, onSignal, onCool = null }) {
    this.sensor = sensor;
    this.onCool = typeof onCool === "function" ? onCool : null;
    // NaN intervalMs would become setInterval(NaN) = ~1 ms busy loop;
    // NaN thresholds would silently disable signals. Invalid values
    // fall back to defaults instead of failing open or spinning.
    this.intervalMs = Number.isFinite(intervalMs) ? Math.max(50, intervalMs) : 1000;
    this.cooldownMs = Number.isFinite(cooldownMs) ? Math.max(0, cooldownMs) : 15_000;
    this.onSignal = onSignal;
    this.t = {
      memoryHigh: 0.8, memoryLow: 0.65, memoryEscalation: 0.05,
      eventLoopHigh: 0.9, eventLoopLow: 0.7,
      delayHighMs: 250, delayLowMs: 100, delayEscalationMs: 250,
      // ELU-only crossings need delay corroboration (external-load
      // false throttle at ELU 1.0 / delay 75.6 ms, shadow trial).
      delayCorroborationMs: 100,
      dependencyErrorHigh: 0.5, dependencyErrorLow: 0.2,
      dependencyRecentErrorHigh: 0.65,
      dependencySlowHigh: 0.5,
      dependencyDegradedHigh: 0.5,
      // Repeated timer-drift blocks in 5 s: observation signal only.
      blockCountHigh: 3,
      eventLoopConfirmTicks: 2, eventLoopWarmupMs: 2000,
      dependencyMinSamples: 10,
      dependencyRecentMinSamples: 20,
      dependencyEscalation: 0.2
    };
    for (const [k, v] of Object.entries(thresholds ?? {})) {
      if (k in this.t && Number.isFinite(v)) this.t[k] = v;
    }
    this.t.eventLoopConfirmTicks = Math.max(1, Math.floor(this.t.eventLoopConfirmTicks));
    this.t.eventLoopWarmupMs = Math.max(0, this.t.eventLoopWarmupMs);
    this.eventLoopHotTicks = 0;
    this.startedAt = Date.now();
    this.armed = { memory: true, eventLoop: true, dependency: true, eventLoopBlock: true };
    this.firedValue = { memory: null, eventLoop: null, dependency: null, eventLoopBlock: null };
    this.lastFiredAt = { memory: 0, eventLoop: 0, dependency: 0, eventLoopBlock: 0 };
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    // A throwing sensor/callback must not crash the host process:
    // the protector failing open beats the protector killing the app.
    this.timer = setInterval(() => {
      try { this.tick(); } catch (e) { console.warn("[autonodus] monitor tick failed.", e); }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** One check. Returns the fired signal name or null. Testable directly. */
  tick(snapshotOverride = null) {
    const s = snapshotOverride ?? this.sensor.snapshot({ trigger: "monitor" });
    const t = this.t;
    const n = (v) => (Number.isFinite(v) ? v : 0);

    if (n(s.memoryPressure) < t.memoryLow) {
      // Cooling after a firing is reported once: the healer uses it
      // for an early HALF_OPEN probe instead of letting an OPEN
      // circuit outlive the danger (v1 active recovery 0.700 while
      // pressure had already fallen to ~0.19).
      if (!this.armed.memory) this.onCool?.("memory", s);
      this.armed.memory = true; this.firedValue.memory = null;
    }
    if (n(s.eventLoopUtilization) < t.eventLoopLow && n(s.eventLoopDelayP95Ms) < t.delayLowMs) {
      this.armed.eventLoop = true; this.firedValue.eventLoop = null;
    }
    if (n(s.eventLoopBlockCount) < 1) {
      this.armed.eventLoopBlock = true; this.firedValue.eventLoopBlock = null;
    }
    // Rearm on the recent slice only: the long-window error rate
    // stays above the low bar for up to a minute after a fault, and
    // requiring it kept the dependency signal disarmed through a
    // second, distinct fault (shadow trial v2: store-slow fired,
    // store-fail 65 s later with recent error rate 1.0 never fired).
    if (n(s.dependencyRecentErrorRate) < t.dependencyErrorLow &&
        n(s.dependencyRecentSlowRate) < t.dependencyErrorLow &&
        n(s.dependencyRecentDegradedRate) < t.dependencyErrorLow) {
      this.armed.dependency = true; this.firedValue.dependency = null;
    }

    const depValue = Math.max(
      n(s.dependencyErrorRate), n(s.dependencyRecentErrorRate),
      n(s.dependencyRecentSlowRate), n(s.dependencyRecentDegradedRate));
    const depHot =
      // Long window counts only if the recent slice is not clean
      // (stale-window refires into recovery, shadow trial v2).
      (n(s.dependencySamples) >= t.dependencyMinSamples &&
        n(s.dependencyErrorRate) >= t.dependencyErrorHigh &&
        (n(s.dependencyRecentSamples) < t.dependencyRecentMinSamples ||
         n(s.dependencyRecentErrorRate) >= 0.3 ||
         n(s.dependencyRecentDegradedRate) >= 0.3)) ||
      (n(s.dependencyRecentSamples) >= t.dependencyRecentMinSamples &&
        (n(s.dependencyRecentErrorRate) >= t.dependencyRecentErrorHigh ||
         n(s.dependencyRecentSlowRate) >= t.dependencySlowHigh ||
         // Degraded needs a slow component (see strategies.js):
         // pure-error share >= 0.5 is binomial noise at 30% partial
         // failure and fired harmful cache-only in the guard run.
         (n(s.dependencyRecentDegradedRate) >= t.dependencyDegradedHigh &&
          n(s.dependencyRecentSlowRate) >= 0.25)));
    const elValue = Math.max(n(s.eventLoopUtilization), n(s.eventLoopDelayP95Ms) / 1000);
    const elDelayHot = n(s.eventLoopDelayP95Ms) >= t.delayHighMs;
    // ELU saturation without scheduling delay is not corroborated
    // harm (external load); it neither confirms nor fires.
    const elRawHot = elDelayHot ||
      (n(s.eventLoopUtilization) >= t.eventLoopHigh &&
       n(s.eventLoopDelayP95Ms) >= t.delayCorroborationMs);
    this.eventLoopHotTicks = elRawHot ? this.eventLoopHotTicks + 1 : 0;
    const elHot = elDelayHot ||
      (Date.now() - this.startedAt >= t.eventLoopWarmupMs &&
       this.eventLoopHotTicks >= t.eventLoopConfirmTicks);
    const blockHot = n(s.eventLoopBlockCount) >= t.blockCountHigh;

    let signal = null, value = null, escalation = false;
    if (n(s.memoryPressure) >= t.memoryHigh &&
        (this.armed.memory ||
         (this.firedValue.memory != null &&
          n(s.memoryPressure) >= this.firedValue.memory + t.memoryEscalation))) {
      signal = "memory"; value = n(s.memoryPressure);
      escalation = !this.armed.memory;
    } else if (depHot &&
        (this.armed.dependency ||
         (this.firedValue.dependency != null &&
          depValue >= this.firedValue.dependency + t.dependencyEscalation) ||
         // Renewal: still as bad after cooldown. Cache-only mode has
         // a TTL; without refiring, protection lapses mid-fault and
         // a second fault at the same severity is invisible because
         // escalation (+0.2) is unreachable near the 1.0 ceiling.
         (this.firedValue.dependency != null &&
          depValue >= this.firedValue.dependency - 0.05 &&
          Date.now() - this.lastFiredAt.dependency >= this.cooldownMs))) {
      signal = "dependency"; value = depValue;
    } else if (elHot &&
        (this.armed.eventLoop ||
         (this.firedValue.eventLoop != null &&
          elValue >= this.firedValue.eventLoop + t.delayEscalationMs / 1000))) {
      signal = "eventLoop"; value = elValue;
    } else if (blockHot && this.armed.eventLoopBlock) {
      // Observation only (see sensor block probe): repeated blocking
      // is recorded; mitigation still needs the signals above.
      signal = "eventLoopBlock"; value = n(s.eventLoopBlockCount);
    }
    if (!signal) return null;

    const now = Date.now();
    // Memory escalation (throttle band -> breaker band) bypasses
    // cooldown: waiting out a cooldown while heap climbs to OOM is
    // exactly the failure this signal exists to prevent.
    if (!escalation && now - this.lastFiredAt[signal] < this.cooldownMs) return null;
    this.armed[signal] = false;
    this.firedValue[signal] = value;
    this.lastFiredAt[signal] = now;
    this.onSignal?.(signal, s);
    return signal;
  }
}
