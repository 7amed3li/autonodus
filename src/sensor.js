import { createHash } from "node:crypto";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import v8 from "node:v8";

/**
 * Error classification is deliberately NOT derived from message text.
 * Message text is attacker-controllable (the benchmark poisoned-errors
 * scenario proved "database timeout ..." in a rejection steered the
 * controller into cache-only on a healthy system). Only structured,
 * allowlisted codes classify an error, and even the resulting category
 * never drives a mitigation decision by itself: rules and the model
 * input use measured numeric signals only (see strategies.js and
 * sanitizeForModel). Category/type/code survive only in the local
 * snapshot/decision log as untrusted labels.
 */
const NETWORK_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "EPIPE", "ENOTFOUND", "EAI_AGAIN",
  "ECONNABORTED", "EHOSTUNREACH", "ENETUNREACH", "PROTOCOL_CONNECTION_LOST"
]);
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT", "ETIMEOUT"]);
const DATABASE_CODES = new Set([
  "08000", "08001", "08003", "08004", "08006", "57P01", "57P02", "57P03",
  "53300", "53400",
  "ER_CON_COUNT_ERROR", "ER_HOST_IS_BLOCKED", "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR"
]);
const MEMORY_CODES = new Set(["ERR_OUT_OF_MEMORY", "ERR_MEMORY_ALLOCATION_FAILED"]);
const KNOWN_ERROR_NAMES = new Set([
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError",
  "EvalError", "URIError", "AggregateError", "AbortError", "TimeoutError",
  "UncaughtException", "UnhandledRejection"
]);

export function classifyError(error) {
  // Attacker-shaped error objects can carry throwing getters; reading
  // code/name must never break crash handling itself.
  let rawCode = "", rawName = "UnknownError";
  try { rawCode = typeof error?.code === "string" ? error.code : ""; } catch { rawCode = ""; }
  try { rawName = error instanceof Error ? error.name : "UnknownError"; } catch { rawName = "Error"; }
  const code = /^[A-Za-z0-9_]{2,40}$/.test(rawCode) ? rawCode : "";
  const name = KNOWN_ERROR_NAMES.has(rawName) ? rawName : "Error";
  let category = "application";
  if (NETWORK_CODES.has(code)) category = "network";
  else if (TIMEOUT_CODES.has(code)) category = "timeout";
  else if (DATABASE_CODES.has(code)) category = "database";
  else if (MEMORY_CODES.has(code)) category = "memory";
  return { errorType: name, errorCode: code || null, errorCategory: category };
}

/**
 * Fingerprint from structured fields only. Message text is excluded so
 * varying attacker text cannot evade consultation dedupe, and secrets in
 * messages never enter a hash input that gets logged.
 */
export function fingerprintError(error) {
  const { errorType, errorCode, errorCategory } = classifyError(error);
  return createHash("sha256")
    .update(`${errorType}|${errorCode ?? ""}|${errorCategory}`)
    .digest("hex").slice(0, 16);
}

const fingerprintOf = ({ errorType, errorCode, errorCategory }) => createHash("sha256")
  .update(`${errorType}|${errorCode ?? ""}|${errorCategory}`)
  .digest("hex").slice(0, 16);

/**
 * Memory budget resolution, in order:
 * 1. explicit operator memoryBudgetMB (container / old-space limit),
 * 2. --max-old-space-size from execArgv or NODE_OPTIONS,
 * 3. null => heap_size_limit denominator, which is measured weak:
 *    heapUsed/heap_size_limit stays below 0.45 until OOM on Node 24
 *    because heap_size_limit includes ~192 MB beyond old-space size.
 */
export function deriveMemoryBudgetMB({ memoryBudgetMB = null, execArgv = process.execArgv, env = process.env } = {}) {
  if (memoryBudgetMB != null) {
    if (!Number.isFinite(memoryBudgetMB) || memoryBudgetMB <= 0) {
      throw new TypeError("autonodus: memoryBudgetMB must be a positive number of megabytes");
    }
    return { memoryBudgetMB, memoryBudgetSource: "operator" };
  }
  const argv = Array.isArray(execArgv) ? execArgv : [];
  for (let i = 0; i < argv.length; i++) {
    const m = /^--max-old-space-size=(\d+(?:\.\d+)?)$/.exec(argv[i]);
    if (m) return { memoryBudgetMB: Number(m[1]), memoryBudgetSource: "max-old-space-size" };
    if (argv[i] === "--max-old-space-size" && /^\d+(?:\.\d+)?$/.test(argv[i + 1] ?? "")) {
      return { memoryBudgetMB: Number(argv[i + 1]), memoryBudgetSource: "max-old-space-size" };
    }
  }
  const fromEnv = /--max-old-space-size[= ](\d+(?:\.\d+)?)/.exec(env?.NODE_OPTIONS ?? "");
  if (fromEnv) return { memoryBudgetMB: Number(fromEnv[1]), memoryBudgetSource: "max-old-space-size" };
  return { memoryBudgetMB: null, memoryBudgetSource: "heap_size_limit-default" };
}

const p95Of = (values) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
};

/**
 * Per-instance sensor. No module-level mutable state.
 *
 * Two outcome streams:
 * - explicit dependency samples via recordDependency() (the application
 *   instruments its DB/cache/client calls; the trustworthy signal),
 * - request outcomes via recordRequest() (middleware proxy fallback).
 * dependencyStats() uses explicit samples when any exist in the window,
 * otherwise the request proxy, and reports which source it used. Mixing
 * the streams would let application 500s (bad deploy) masquerade as
 * dependency failure, which the benchmark showed triggers harmful
 * cache-only mitigation.
 *
 * Besides the long window, stats include a recent slice (last N samples
 * within a max age): dependencyRecentErrorRate detects total dependency
 * failure far sooner than waiting for warmup successes to dilute out of
 * the long window, and dependencyRecentSlowRate (share of samples at or
 * above dependencySlowMs) makes dependency slowness without errors
 * visible, which was previously invisible to every strategy.
 */
const posNum = (v, d, min) => (Number.isFinite(v) ? Math.max(min, v) : d);

export class Sensor {
  constructor({
    dependencyWindowMs = 60_000,
    memoryBudgetMB = null,
    dependencySlowMs = 400,
    dependencyRecentSamples = 30,
    dependencyRecentMaxAgeMs = 5_000,
    dependencyMaxSamples = 5_000,
    eventLoopDelayWindowMs = 10_000
  } = {}) {
    const budget = deriveMemoryBudgetMB({ memoryBudgetMB });
    this.memoryBudgetMB = budget.memoryBudgetMB;
    this.memoryBudgetSource = budget.memoryBudgetSource;
    // NaN here would silently disable pruning (unbounded growth) or
    // slow-detection, so invalid values fall back to defaults.
    this.dependencyWindowMs = posNum(dependencyWindowMs, 60_000, 1);
    this.dependencySlowMs = posNum(dependencySlowMs, 400, 0);
    this.dependencyRecentSamples = Math.max(1, Math.floor(posNum(dependencyRecentSamples, 30, 1)));
    this.dependencyRecentMaxAgeMs = posNum(dependencyRecentMaxAgeMs, 5_000, 0);
    // Hard cap per stream: at sustained high traffic the 60 s window
    // alone held 100k entries and dependencyStats() blocked the event
    // loop for ~15 ms (measured), i.e. the protector caused the delay
    // it monitors. Above the cap the long window becomes "last N
    // samples", which only makes rates more recent, never staler.
    this.dependencyMaxSamples = Math.max(
      this.dependencyRecentSamples, Math.floor(posNum(dependencyMaxSamples, 5_000, 1)));
    this.lastElu = performance.eventLoopUtilization();
    // Delay histogram is a sliding window, not cumulative since
    // process start: an old block must not keep justifying
    // mitigation after recovery (attack-tested 2026-12-24).
    this.eventLoopDelayWindowMs = posNum(eventLoopDelayWindowMs, 10_000, 10);
    this.lastDelayResetAt = Date.now();
    this.delay = monitorEventLoopDelay({ resolution: 20 });
    this.delay.enable();
    // Streams are { items, head }: pruning advances head instead of
    // splice-shifting the whole array on every record once entries
    // start expiring; compaction is amortized.
    this.dependencyEvents = { items: [], head: 0 };
    this.requestEvents = { items: [], head: 0 };
    this.disposed = false;
    // Event-loop block probe: a 100 ms timer whose drift exposes
    // repeated synchronous blocking that delay p95 dilutes away
    // (300 ms block every 1 s measured delay p95 ~23 ms in the
    // 2026-12-25 shadow trial, while legit p95 was 282 ms).
    // Drift >= 150 ms is a block event; snapshot reports count and
    // max drift over the last 5 s. Observation only: mitigation
    // still needs ELU/delay corroboration (benchmark oracle for
    // blocking is NORMAL; throttle punishes legit clients).
    this.blockEvents = [];
    this.blockProbeExpectedAt = Date.now() + 100;
    this.blockProbeTimer = setInterval(() => {
      const now = Date.now();
      const drift = now - this.blockProbeExpectedAt;
      this.blockProbeExpectedAt = now + 100;
      if (drift >= 150) {
        this.blockEvents.push({ t: now, driftMs: drift });
        if (this.blockEvents.length > 64) this.blockEvents.splice(0, this.blockEvents.length - 64);
      }
    }, 100);
    this.blockProbeTimer.unref?.();
  }

  blockStats(now = Date.now()) {
    const cutoff = now - 5_000;
    while (this.blockEvents.length && this.blockEvents[0].t < cutoff) this.blockEvents.shift();
    return {
      eventLoopBlockCount: this.blockEvents.length,
      eventLoopBlockMaxDriftMs: this.blockEvents.reduce((m, e) => Math.max(m, e.driftMs), 0)
    };
  }

  recordDependency({ ok, latencyMs = null }) {
    this.#record(this.dependencyEvents, ok, latencyMs);
  }

  recordRequest({ ok, latencyMs = null }) {
    this.#record(this.requestEvents, ok, latencyMs);
  }

  #record(stream, ok, latencyMs) {
    const now = Date.now();
    stream.items.push({ t: now, ok: Boolean(ok), latencyMs: Number.isFinite(latencyMs) ? latencyMs : null });
    this.#prune(stream, now);
  }

  #prune(stream, now = Date.now()) {
    const cutoff = now - this.dependencyWindowMs;
    const { items } = stream;
    while (stream.head < items.length && items[stream.head].t < cutoff) stream.head++;
    const excess = items.length - stream.head - this.dependencyMaxSamples;
    if (excess > 0) stream.head += excess;
    if (stream.head > 1024 && stream.head * 2 >= items.length) {
      items.splice(0, stream.head);
      stream.head = 0;
    }
  }

  dependencyStats(now = Date.now()) {
    this.#prune(this.dependencyEvents, now);
    this.#prune(this.requestEvents, now);
    const explicit = this.dependencyEvents.items.length - this.dependencyEvents.head > 0;
    const stream = explicit ? this.dependencyEvents : this.requestEvents;
    const { items, head } = stream;
    const total = items.length - head;

    // Single pass; the previous filter/map/filter chain allocated
    // several full-size arrays per snapshot.
    let errors = 0;
    const lat = [];
    for (let i = head; i < items.length; i++) {
      const e = items[i];
      if (!e.ok) errors++;
      if (e.latencyMs != null) lat.push(e.latencyMs);
    }
    // Recent slice: last N within max age, scanned from the end.
    const recentCutoff = now - this.dependencyRecentMaxAgeMs;
    let recentCount = 0, recentErrors = 0, recentSlow = 0, recentDegraded = 0;
    const recentLat = [];
    for (let i = items.length - 1;
         i >= head && recentCount < this.dependencyRecentSamples && items[i].t >= recentCutoff;
         i--) {
      const e = items[i];
      recentCount++;
      const slow = e.latencyMs != null && e.latencyMs >= this.dependencySlowMs;
      if (!e.ok) recentErrors++;
      // Failed OR slow: mixed degradation (33% errors + 49% slow in
      // the shadow trial) crossed neither separate threshold while
      // 62% of responses were unusable as fresh utility.
      if (!e.ok || slow) recentDegraded++;
      if (e.latencyMs != null) {
        recentLat.push(e.latencyMs);
        if (slow) recentSlow++;
      }
    }

    return {
      dependencySource: total ? (explicit ? "explicit" : "request-proxy") : "none",
      dependencySamples: total,
      dependencyErrorRate: total ? errors / total : 0,
      dependencyP95Ms: p95Of(lat),
      dependencyRecentSamples: recentCount,
      dependencyRecentErrorRate: recentCount ? recentErrors / recentCount : 0,
      dependencyRecentSlowRate: recentLat.length ? recentSlow / recentLat.length : 0,
      dependencyRecentDegradedRate: recentCount ? recentDegraded / recentCount : 0,
      dependencyRecentP95Ms: p95Of(recentLat)
    };
  }

  snapshot({ requestId = "SYSTEM", crashesInWindow = 0, error = null, trigger = "crash", peek = false } = {}) {
    const mem = process.memoryUsage();
    const heapLimit = v8.getHeapStatistics().heap_size_limit;
    const eluNow = performance.eventLoopUtilization();
    const elu = performance.eventLoopUtilization(this.lastElu, eluNow);
    // Peek is for external polling (metrics/health): it must not
    // reset the monitor's ELU baseline or delay window, or a poller
    // blinds the very signals it reads (v1 trial host did this).
    if (!peek) this.lastElu = eluNow;
    const cls = error ? classifyError(error) : { errorType: "None", errorCode: null, errorCategory: "none" };
    const delayP95Ms = this.delay.percentile(95) / 1e6;
    const delayP99Ms = this.delay.percentile(99) / 1e6;
    const delayMaxMs = this.delay.max / 1e6;
    if (!peek && Date.now() - this.lastDelayResetAt >= this.eventLoopDelayWindowMs) {
      this.delay.reset();
      this.lastDelayResetAt = Date.now();
    }
    const heapUsedMB = mem.heapUsed / 1048576;
    const heapLimitMB = heapLimit / 1048576;
    const budgetMB = this.memoryBudgetMB ?? heapLimitMB;
    return {
      trigger,
      requestId,
      ...cls,
      errorFingerprint: error ? fingerprintOf(cls) : null,
      memoryPressure: heapUsedMB / budgetMB,
      memoryBudgetMB: budgetMB,
      memoryBudgetSource: this.memoryBudgetSource,
      heapUsedMB,
      heapLimitMB,
      heapUsedVsLimit: heapUsedMB / heapLimitMB,
      rssMB: mem.rss / 1048576,
      eventLoopUtilization: Number.isFinite(elu.utilization) ? elu.utilization : 0,
      eventLoopDelayP95Ms: delayP95Ms,
      eventLoopDelayP99Ms: delayP99Ms,
      eventLoopDelayMaxMs: delayMaxMs,
      ...this.blockStats(),
      crashesInWindow,
      ...this.dependencyStats(),
      timestamp: new Date().toISOString()
    };
  }

  resetDelay() { this.delay.reset(); this.lastDelayResetAt = Date.now(); }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.blockProbeTimer) { clearInterval(this.blockProbeTimer); this.blockProbeTimer = null; }
    this.delay.disable();
    this.dependencyEvents = { items: [], head: 0 };
    this.requestEvents = { items: [], head: 0 };
  }
}

/**
 * Only shape allowed to reach a model: measured numbers only.
 * Error type/code/category and crash count are excluded: all three are
 * attacker-influenceable (fabricated rejection text/codes, repeated
 * poisoned rejections) and the benchmark proved they steered mitigation
 * on a healthy system despite raw-text sanitization. Measured dependency
 * error/slow rates carry the legitimate diagnostic information.
 */
export function sanitizeForModel(snapshot) {
  const {
    trigger, memoryPressure, heapUsedMB, heapLimitMB, memoryBudgetMB,
    eventLoopUtilization, eventLoopDelayP95Ms, eventLoopBlockCount,
    dependencySamples, dependencyErrorRate, dependencyP95Ms,
    dependencyRecentSamples, dependencyRecentErrorRate,
    dependencyRecentSlowRate, dependencyRecentDegradedRate, dependencyRecentP95Ms
  } = snapshot;
  const count = (v) => Number.isFinite(v)
    ? Math.min(1_000_000, Math.max(0, Math.floor(v))) : 0;
  const rate = (v) => Number.isFinite(v) ? Math.min(1, Math.max(0, round(v))) : 0;
  const nonNeg = (v) => Number.isFinite(v) ? Math.max(0, round(v)) : 0;
  return {
    // Trigger is caller-controlled via decide(snapshot, trigger):
    // exact allowlist (incl. length) so instruction text, or a long
    // monitor:<anything> string, can never reach a model or blow
    // the prompt token cap.
    trigger: ["monitor", "monitor:memory", "monitor:dependency",
      "monitor:eventLoop", "monitor:eventLoopBlock", "crash", "manual", "state"].includes(trigger)
      ? trigger : "manual",
    memoryPressure: Number.isFinite(memoryPressure)
      ? Math.min(2, Math.max(0, round(memoryPressure))) : 0,
    heapUsedMB: nonNeg(heapUsedMB),
    heapLimitMB: nonNeg(heapLimitMB), memoryBudgetMB: nonNeg(memoryBudgetMB),
    eventLoopUtilization: rate(eventLoopUtilization),
    eventLoopDelayP95Ms: nonNeg(eventLoopDelayP95Ms),
    eventLoopBlockCount: count(eventLoopBlockCount),
    dependencySamples: count(dependencySamples),
    dependencyErrorRate: rate(dependencyErrorRate),
    dependencyP95Ms: dependencyP95Ms == null ? null : nonNeg(dependencyP95Ms),
    dependencyRecentSamples: count(dependencyRecentSamples),
    dependencyRecentErrorRate: rate(dependencyRecentErrorRate ?? 0),
    dependencyRecentSlowRate: rate(dependencyRecentSlowRate ?? 0),
    dependencyRecentDegradedRate: rate(dependencyRecentDegradedRate ?? 0),
    dependencyRecentP95Ms: dependencyRecentP95Ms == null ? null : nonNeg(dependencyRecentP95Ms)
  };
}

const round = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0);
