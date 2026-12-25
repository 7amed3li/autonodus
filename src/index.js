import { AsyncLocalStorage } from "node:async_hooks";
import { AiCommand, ControlPlane } from "./control-plane.js";
import { DecisionLog } from "./decision-log.js";
import { createHealerMiddleware, createTracerMiddleware } from "./middleware.js";
import { Monitor } from "./monitor.js";
import { Sensor, fingerprintError, sanitizeForModel } from "./sensor.js";
import {
  resolveStrategy, rulesDecision, degradationPresent, governCommand
} from "./strategies.js";

export { AiCommand, ControlPlane, ControlState } from "./control-plane.js";
export {
  Sensor, classifyError, fingerprintError, sanitizeForModel, deriveMemoryBudgetMB
} from "./sensor.js";
export { DecisionLog, sanitizeUsage } from "./decision-log.js";
export { Monitor } from "./monitor.js";
export {
  createRulesStrategy, createLlmStrategy, createHybridStrategy,
  createAlwaysNormalStrategy, rulesDecision, isClearSignal, DEFAULT_THRESHOLDS,
  degradationPresent, mitigationCorroborated, governCommand, eventLoopThrottleSignal
} from "./strategies.js";
export { consultGemini, validateCommand, FEW_SHOT_EXAMPLES } from "./ai-brain.js";
export {
  KNOWLEDGE_VERSION, KNOWLEDGE_FINGERPRINT, KNOWLEDGE_TOKEN_CAP, CORE_PROMPT,
  KNOWLEDGE_RULES, KNOWLEDGE_EXAMPLES, signalFingerprint, retrieveKnowledge,
  buildKnowledgePrompt, forbiddenActions, applyVeto, estimateTokens
} from "./knowledge.js";

/**
 * autonodus research build.
 * Per-instance state only (1.0.1 shared crash/consultation state across
 * instances at module level), proactive monitoring, consultation rate
 * limiting + fingerprint dedupe, full decision log, dispose().
 *
 * NOTE: continuing after uncaughtException is unsafe per Node docs; it is
 * kept for compatibility but can be disabled with handleProcessErrors:false,
 * and the crash-loop shield no longer exits unless exitOnCrashLoop:true.
 */
let warnedDefaultMemoryBudget = false;

function deepFreezeCopy(v) {
  let copy;
  try { copy = structuredClone(v); }
  catch { copy = JSON.parse(JSON.stringify(v ?? null)); }
  const freeze = (x) => {
    if (x && typeof x === "object" && !Object.isFrozen(x)) {
      for (const y of Object.values(x)) freeze(y);
      Object.freeze(x);
    }
    return x;
  };
  return freeze(copy);
}

export function createHealer(options = {}) {
  // Validate before allocating resources: aiConsult + a named
  // strategy must throw, never silently replace the strategy.
  resolveStrategy({ ...options,
    strategy: options.strategy ?? (typeof options.aiConsult === "function" ? "custom" : "rules") });
  const config = {
    geminiApiKey: options.geminiApiKey ?? process.env.AUTONODUS_GEMINI_KEY,
    model: options.model,
    throttleRps: options.throttleRps ?? 10,
    recoveryTimeout: options.recoveryTimeout ?? 30_000,
    modeTtlMs: options.modeTtlMs ?? 60_000,
    probeTimeoutMs: options.probeTimeoutMs ?? 10_000,
    strategy: options.strategy ?? (typeof options.aiConsult === "function" ? "custom" : "rules"),
    thresholds: options.thresholds,
    consult: options.consult,
    fetchImpl: options.fetchImpl,
    endpoint: options.endpoint,
    timeoutMs: options.timeoutMs,
    allowCustomEndpoint: options.allowCustomEndpoint ?? false,
    consultTimeoutMs: Number.isFinite(options.consultTimeoutMs)
      ? Math.max(10, options.consultTimeoutMs)
      : (Number.isFinite(options.timeoutMs) ? Math.max(10, options.timeoutMs) : 30_000),
    maxConcurrentConsults: Number.isFinite(options.maxConcurrentConsults)
      ? Math.max(1, Math.floor(options.maxConcurrentConsults)) : 2,
    probeCheck: typeof options.probeCheck === "function" ? options.probeCheck : null,
    probePath: options.probePath ?? null,
    monitorIntervalMs: options.monitorIntervalMs ?? 1000,
    monitorCooldownMs: options.monitorCooldownMs ?? 15_000,
    enableMonitor: options.enableMonitor ?? true,
    handleProcessErrors: options.handleProcessErrors ?? true,
    exitOnCrashLoop: options.exitOnCrashLoop ?? false,
    crashLoopThreshold: options.crashLoopThreshold ?? 3,
    crashLoopWindowMs: options.crashLoopWindowMs ?? 10_000,
    maxConsultsPerMinute: options.maxConsultsPerMinute ?? 6,
    dedupeWindowMs: options.dedupeWindowMs ?? 60_000,
    immediateLocalProtection: options.immediateLocalProtection ?? true,
    // Shadow mode: compute and log every decision, apply none of them.
    // No throttle, breaker, cache-only, NORMAL release, probe, or
    // process exit; middleware is pass-through. For evaluating on a
    // real service before trusting autonodus with actions.
    shadowMode: Boolean(options.shadowMode),
    isHealthy: options.isHealthy,
    onStateChange: options.onStateChange ?? null,
    onCrashCaptured: options.onCrashCaptured ?? null,
    onAiConsulted: options.onAiConsulted ?? null,
    onDecision: options.onDecision ?? null,
    debug: Boolean(options.debug)
  };
  // Captured once and frozen: a custom strategy/consult receives
  // config and must not be able to flip shadowMode (or thresholds,
  // limits) mid-decision and escape observe-only mode.
  const shadowMode = config.shadowMode;
  Object.freeze(config);
  // Rules/always-normal decisions cost nothing and must not consume
  // the model consult budget (previously shadow would-be logs went
  // silently missing after maxConsultsPerMinute decisions).
  const consultGoverned = !["rules", "always-normal"].includes(config.strategy);

  const needsModel = ["llm-zero-shot", "llm-few-shot", "hybrid", "hybrid-core",
    "hybrid-knowledge-rules", "hybrid-knowledge", "hybrid-shadow"].includes(config.strategy) &&
    typeof options.aiConsult !== "function";
  if (needsModel && !config.geminiApiKey && !config.consult) {
    throw new Error(
      "autonodus: strategy requires geminiApiKey/AUTONODUS_GEMINI_KEY, a custom consult, or aiConsult. " +
      "Use strategy:'rules' for model-free operation.");
  }

  const asyncStorage = new AsyncLocalStorage();
  const sensor = new Sensor({
    dependencyWindowMs: options.dependencyWindowMs ?? 60_000,
    memoryBudgetMB: options.memoryBudgetMB ?? null,
    dependencySlowMs: options.dependencySlowMs ?? 400,
    dependencyRecentSamples: options.dependencyRecentSamples ?? 30,
    dependencyRecentMaxAgeMs: options.dependencyRecentMaxAgeMs ?? 5_000,
    eventLoopDelayWindowMs: options.eventLoopDelayWindowMs ?? 10_000
  });
  if (sensor.memoryBudgetSource === "heap_size_limit-default" &&
      options.warnOnDefaultMemoryBudget !== false && !warnedDefaultMemoryBudget) {
    warnedDefaultMemoryBudget = true;
    console.warn(
      "[autonodus] No memoryBudgetMB and no --max-old-space-size: memory pressure " +
      "uses heap_size_limit, which stays below 0.45 until OOM and will not warn " +
      "early. Set memoryBudgetMB from your container/old-space limit.");
  }
  const controlPlane = new ControlPlane({
    recoveryTimeout: config.recoveryTimeout,
    modeTtlMs: config.modeTtlMs,
    probeTimeoutMs: config.probeTimeoutMs,
    onStateChange: config.onStateChange
  });
  const decisionLog = new DecisionLog({ onEntry: config.onDecision });
  const decide = resolveStrategy({ ...options, strategy: config.strategy });

  // --- per-instance consultation governance ---
  const recentCrashes = [];
  const inFlight = new Set();
  const consultTimes = [];
  const seenFingerprints = new Map(); // fingerprint -> last consult time
  let disposed = false;
  let warnedMissingContext = false;

  function consultAllowed(fingerprint) {
    const now = Date.now();
    while (consultTimes.length && now - consultTimes[0] > 60_000) consultTimes.shift();
    // Bound dedupe state: prune expired, cap size (oldest first).
    for (const [k, t] of seenFingerprints) {
      if (now - t >= config.dedupeWindowMs) seenFingerprints.delete(k);
    }
    while (seenFingerprints.size > 1000) {
      seenFingerprints.delete(seenFingerprints.keys().next().value);
    }
    if (consultTimes.length >= config.maxConsultsPerMinute) return "rate-limit";
    if (fingerprint && now - (seenFingerprints.get(fingerprint) ?? 0) < config.dedupeWindowMs) {
      return "duplicate";
    }
    return null;
  }

  async function runDecision(snapshot, trigger) {
    // A crash on a measurably healthy system never reaches a consult:
    // fabricated/poisoned rejections must not spend model calls or
    // steer mitigation. Monitor triggers are measured crossings and
    // manual decide() is an explicit operator action; both proceed.
    if (trigger === "crash" && !degradationPresent(snapshot, config.thresholds)) {
      decisionLog.record({
        trigger, source: "governance", command: AiCommand.NORMAL_MODE,
        outcome: "skipped", reason: "uncorroborated-crash",
        input: sanitizeForModel(snapshot)
      });
      return AiCommand.NORMAL_MODE;
    }
    // Block observation is decided by rules only: repeated blocking
    // is recorded for visibility, never spends a model consult, and
    // a NORMAL outcome is never applied (it must not release a real
    // mitigation; benchmark oracle for blocking is NORMAL).
    const observation = trigger === "monitor:eventLoopBlock";
    const blocked = consultGoverned && !observation
      ? consultAllowed(snapshot.errorFingerprint) : null;
    if (blocked) {
      decisionLog.record({
        trigger, source: "governance", command: null, outcome: "skipped",
        reason: blocked, input: sanitizeForModel(snapshot)
      });
      return null;
    }
    if (consultGoverned && !observation && inFlight.size >= config.maxConcurrentConsults) {
      // Hanging consults cannot pile up: rules floor applies instead.
      const governed = governCommand(AiCommand.NORMAL_MODE, snapshot,
        config.thresholds, "concurrency-fallback");
      decisionLog.record({
        trigger, source: "governance", command: governed.command,
        outcome: shadowMode ? "shadow" : "skipped",
        reason: "concurrency-limit",
        ...(shadowMode
          ? { shadowMode: true, applied: false, wouldApply: governed.command } : {}),
        input: sanitizeForModel(snapshot)
      });
      if (!shadowMode && governed.command &&
          governed.command !== AiCommand.NORMAL_MODE) {
        controlPlane.applyCommand(governed.command);
      }
      return governed.command;
    }
    if (consultGoverned && !observation) {
      consultTimes.push(Date.now());
      if (snapshot.errorFingerprint) seenFingerprints.set(snapshot.errorFingerprint, Date.now());
    }

    const controller = new AbortController();
    inFlight.add(controller);
    try {
      const started = performance.now();
      let timer = null;
      // The strategy gets a frozen copy: mutating snapshot signals
      // mid-decision must not fake corroboration for governance,
      // which runs on the original snapshot below.
      const decideSnapshot = deepFreezeCopy(snapshot);
      const decideFn = observation
        ? async (s) => ({ command: rulesDecision(s, config.thresholds),
            source: "rules-observation", latencyMs: 0, usage: null, invalid: false })
        : decide;
      const result = await Promise.race([
        decideFn(decideSnapshot, { config, signal: controller.signal }),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            controller.abort(new Error("consult-timeout"));
            resolve({ command: null, source: "consult-timeout", invalid: true,
              latencyMs: Math.round(performance.now() - started), usage: null });
          }, config.consultTimeoutMs);
          timer.unref?.();
        })
      ]).finally(() => clearTimeout(timer));
      // General governance for every strategy: hard veto of
      // disproportionate mitigation + floor against model NORMAL
      // cancelling corroborated mitigation (see governCommand).
      const governed = governCommand(result.command, snapshot,
        config.thresholds, result.source);
      const vetoed = Boolean(result.vetoed) || governed.vetoed;
      const observeOnly = observation && governed.command === AiCommand.NORMAL_MODE;
      const entry = decisionLog.record({
        trigger,
        source: result.source,
        command: governed.command,
        outcome: shadowMode ? "shadow"
          : observeOnly ? "observed"
          : governed.vetoed ? "vetoed-fallback-rules"
          : governed.command ? "applied" : (result.invalid ? "invalid" : "no-command"),
        ...(shadowMode
          ? { shadowMode: true, applied: false, wouldApply: governed.command }
          : observeOnly ? { applied: false } : {}),
        latencyMs: result.latencyMs,
        usage: result.usage,
        knowledge: result.knowledge ?? null,
        vetoed,
        vetoedCommand: governed.vetoedCommand ?? result.vetoedCommand ?? null,
        floored: governed.floored,
        shadow: result.shadow ?? null,
        input: sanitizeForModel(snapshot),
        stateBefore: controlPlane.getSnapshot()
      });
      // A throwing callback must not cancel a governed decision.
      try {
        config.onAiConsulted?.({ command: governed.command, diagnosticPayload: snapshot, source: result.source, entry });
      } catch { /* callback failure is not a decision failure */ }
      if (!shadowMode && !observeOnly && governed.command) {
        controlPlane.applyCommand(governed.command);
      }
      return governed.command;
    } catch (e) {
      // A throwing strategy (including one that tries to mutate the
      // frozen snapshot/config) falls back to the rules floor:
      // protection must not depend on strategy good behaviour.
      let governed = { command: AiCommand.NORMAL_MODE };
      let input = null;
      try {
        governed = governCommand(AiCommand.NORMAL_MODE, snapshot,
          config.thresholds, "error-fallback");
        input = sanitizeForModel(snapshot);
      } catch { /* evil snapshot getters: NORMAL, no input */ }
      decisionLog.record({
        trigger, source: "error-fallback-rules", command: governed.command,
        outcome: shadowMode ? "shadow" : "invalid",
        reason: e instanceof Error ? e.name : "unknown",
        ...(shadowMode
          ? { shadowMode: true, applied: false, wouldApply: governed.command } : {}),
        input
      });
      if (!shadowMode && governed.command &&
          governed.command !== AiCommand.NORMAL_MODE) {
        controlPlane.applyCommand(governed.command);
      }
      return governed.command;
    } finally {
      inFlight.delete(controller);
    }
  }

  // Single gate for every direct application outside runDecision
  // (shield, immediate local protection): in shadow mode the command
  // is logged as would-apply and the control plane is never touched.
  function applyOrShadow(command, entry) {
    if (shadowMode) {
      decisionLog.record({
        ...entry, command, outcome: "shadow",
        shadowMode: true, applied: false, wouldApply: command
      });
      return;
    }
    decisionLog.record({ ...entry, command, outcome: "applied" });
    controlPlane.applyCommand(command);
  }

  function crashLoopShield(snapshot) {
    const now = Date.now();
    recentCrashes.push(now);
    while (recentCrashes.length && now - recentCrashes[0] > config.crashLoopWindowMs) recentCrashes.shift();
    if (recentCrashes.length >= config.crashLoopThreshold) {
      // Crash count alone never closes the service, at any traffic
      // level: fabricated rejections are attacker-controllable, and
      // on a low-traffic service two of them used to open the
      // breaker for 30 s (attack-tested 2026-12-24). The shield
      // applies only the mitigation measured degradation already
      // justifies; exit likewise requires corroboration.
      const local = rulesDecision(snapshot, config.thresholds);
      if (local === AiCommand.NORMAL_MODE) {
        decisionLog.record({
          trigger: "crash-loop", source: "shield", command: AiCommand.NORMAL_MODE,
          outcome: "skipped", reason: "uncorroborated-crash-loop",
          crashesInWindow: recentCrashes.length, input: sanitizeForModel(snapshot)
        });
        return false;
      }
      applyOrShadow(local, {
        trigger: "crash-loop", source: "shield",
        crashesInWindow: recentCrashes.length,
        input: sanitizeForModel(snapshot)
      });
      // Shadow mode never exits the process, even when the operator
      // opted into crash-loop exit for active mode.
      if (!shadowMode && config.exitOnCrashLoop) {
        for (const c of inFlight) c.abort(new Error("Crash loop shield activated."));
        process.exit(1);
      }
      return true;
    }
    return false;
  }

  // Crash-flood coalescing: fabricated rejections at high rate must
  // not amplify into snapshot/log/callback work per crash. Beyond
  // 20 processed crashes/s, crashes still count for the shield
  // window but skip snapshot/log/consult; the suppressed count is
  // exposed and attached to the next processed crash entry.
  const processedCrashes = [];
  let suppressedCrashes = 0;

  async function handleCrash(error, errorType) {
    if (disposed) return;
    try {
    const now = Date.now();
    while (processedCrashes.length && now - processedCrashes[0] > 1000) processedCrashes.shift();
    if (processedCrashes.length >= 20) {
      suppressedCrashes++;
      recentCrashes.push(now);
      while (recentCrashes.length && now - recentCrashes[0] > config.crashLoopWindowMs) recentCrashes.shift();
      return;
    }
    processedCrashes.push(now);
    const store = asyncStorage.getStore();
    const requestId = typeof store?.requestId === "string" && store.requestId
      ? store.requestId : "SYSTEM_INTERNAL_CRASH";
    const snapshot = sensor.snapshot({
      requestId, crashesInWindow: recentCrashes.length + 1, error, trigger: "crash"
    });
    if (suppressedCrashes > 0) {
      snapshot.suppressedCrashes = suppressedCrashes;
      suppressedCrashes = 0;
    }
    const shielded = crashLoopShield(snapshot);
    snapshot.errorType = errorType;
    // A throwing callback here previously rejected handleCrash,
    // whose void caller turned it into a fresh unhandledRejection:
    // a self-sustaining crash loop caused by the protector.
    try { config.onCrashCaptured?.(snapshot); } catch { /* see above */ }
    if (shielded) return;
    // Immediate local protection for unambiguous danger; the strategy
    // decision that follows may refine or release it.
    if (config.immediateLocalProtection) {
      const local = rulesDecision(snapshot, config.thresholds);
      if (local !== AiCommand.NORMAL_MODE) {
        applyOrShadow(local, {
          trigger: "crash", source: "local-immediate",
          input: sanitizeForModel(snapshot)
        });
      }
    }
    await runDecision(snapshot, "crash");
    } catch { /* crash handling must never itself crash the host */ }
  }

  const onUncaught = (error) => { void handleCrash(error, "UncaughtException"); };
  const onUnhandled = (reason) => {
    let error;
    try { error = reason instanceof Error ? reason : new Error(String(reason)); }
    catch { error = new Error("unhandled rejection (unprintable reason)"); }
    void handleCrash(error, "UnhandledRejection");
  };
  if (config.handleProcessErrors) {
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnhandled);
  }

  const monitor = new Monitor({
    sensor,
    intervalMs: config.monitorIntervalMs,
    cooldownMs: config.monitorCooldownMs,
    thresholds: options.monitorThresholds,
    onSignal: (signal, snapshot) => {
      if (disposed) return;
      if (config.immediateLocalProtection) {
        const local = rulesDecision(snapshot, config.thresholds);
        if (local !== AiCommand.NORMAL_MODE) {
          applyOrShadow(local, {
            trigger: `monitor:${signal}`, source: "local-immediate",
            input: sanitizeForModel(snapshot)
          });
        }
      }
      void runDecision(snapshot, `monitor:${signal}`);
    },
    onCool: (signal, snapshot) => {
      if (disposed || signal !== "memory") return;
      // Memory cooled below the low band after firing: probe early
      // instead of letting OPEN/throttle outlive the danger. In
      // shadow this is a would-be release entry; nothing changes.
      const state = controlPlane.getSnapshot();
      const eluCool = !(snapshot.eventLoopUtilization >= 0.7) &&
        !(snapshot.eventLoopDelayP95Ms >= 100);
      if (shadowMode) {
        decisionLog.record({
          trigger: "monitor:memory-cool", source: "early-probe",
          command: AiCommand.NORMAL_MODE, outcome: "shadow",
          shadowMode: true, applied: false,
          wouldApply: AiCommand.NORMAL_MODE,
          reason: "memory-cooled-early-probe",
          input: sanitizeForModel(snapshot)
        });
        return;
      }
      if (state.state === "OPEN") {
        decisionLog.record({
          trigger: "monitor:memory-cool", source: "early-probe",
          command: AiCommand.NORMAL_MODE, outcome: "applied",
          reason: "memory-cooled-early-half-open",
          input: sanitizeForModel(snapshot)
        });
        controlPlane.transitionTo("HALF_OPEN");
      } else if (state.mode === AiCommand.ACTIVATE_THROTTLE && eluCool) {
        decisionLog.record({
          trigger: "monitor:memory-cool", source: "early-probe",
          command: AiCommand.NORMAL_MODE, outcome: "applied",
          reason: "memory-cooled-throttle-release",
          input: sanitizeForModel(snapshot)
        });
        controlPlane.applyCommand(AiCommand.NORMAL_MODE);
      }
    }
  });
  if (config.enableMonitor) monitor.start();

  let hasSeenValidContext = false;
  const startupTimer = setTimeout(() => {
    if (!hasSeenValidContext && !warnedMissingContext) {
      warnedMissingContext = true;
      console.warn("[autonodus] Tracer middleware may not be configured correctly");
    }
  }, 5000);
  startupTimer.unref?.();

  const tracerMiddleware = createTracerMiddleware(asyncStorage, {
    onContextDetected: () => { hasSeenValidContext = true; }
  });
  if (config.probeCheck && !shadowMode) {
    // Internal probe: the healer settles HALF_OPEN itself; no user
    // (or attacker) request becomes the probe that closes/reopens.
    controlPlane.on("stateChange", ({ to }) => {
      if (to !== "HALF_OPEN" || disposed) return;
      if (!controlPlane.tryAcquireProbe()) return;
      const token = controlPlane.probeToken;
      let timer = null;
      Promise.race([
        Promise.resolve().then(() => config.probeCheck()),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), config.probeTimeoutMs);
          timer.unref?.();
        })
      ]).then((ok) => controlPlane.recordProbeResult(Boolean(ok), token),
        () => controlPlane.recordProbeResult(false, token))
        .finally(() => clearTimeout(timer));
    });
  }
  const healerMiddleware = createHealerMiddleware(controlPlane, {
    throttleRps: config.throttleRps,
    isHealthy: config.isHealthy,
    sensor,
    internalProbe: Boolean(config.probeCheck),
    probePath: config.probePath,
    shadowMode
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(startupTimer);
    monitor.stop();
    if (config.handleProcessErrors) {
      process.removeListener("uncaughtException", onUncaught);
      process.removeListener("unhandledRejection", onUnhandled);
    }
    for (const c of inFlight) c.abort(new Error("disposed"));
    inFlight.clear();
    sensor.dispose();
    controlPlane.dispose();
  }

  return {
    tracerMiddleware,
    healerMiddleware,
    controlPlane,
    sensor,
    monitor,
    decisionLog,
    /** True when observing only: decisions are logged, never applied. */
    shadowMode,
    /** Would-be decisions recorded in shadow mode (copies). */
    shadowDecisions: () =>
      decisionLog.all().filter((e) => e.outcome === "shadow"),
    /** Manual/experimental entry: run one decision on a snapshot. */
    decide: (snapshot, trigger = "manual") => runDecision(snapshot, trigger),
    /** Record one explicit dependency outcome (preferred signal). */
    recordDependency: (e) => sensor.recordDependency(e),
    /** Wrap an async dependency call, recording ok + latency. */
    wrapDependency: (fn) => async (...args) => {
      const started = performance.now();
      try {
        const out = await fn(...args);
        sensor.recordDependency({ ok: true, latencyMs: Math.round(performance.now() - started) });
        return out;
      } catch (e) {
        sensor.recordDependency({ ok: false, latencyMs: Math.round(performance.now() - started) });
        throw e;
      }
    },
    handleCrash,
    /** Crashes coalesced by flood protection, not yet reported. */
    suppressedCrashes: () => suppressedCrashes,
    dispose
  };
}

export default createHealer;
