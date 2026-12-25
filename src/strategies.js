import { AiCommand } from "./control-plane.js";
import { consultGemini, validateCommand } from "./ai-brain.js";
import { applyVeto, buildKnowledgePrompt } from "./knowledge.js";

/**
 * Comparable decision strategies. Every strategy has the same signature
 * (snapshot, ctx) => Promise<{command, source, latencyMs, usage, invalid}>
 * so experiments can swap them on identical infrastructure, load and faults.
 *
 * Decisions use measured numeric signals only. Error category and crash
 * count never trigger mitigation by themselves: both are
 * attacker-influenceable, and the poisoned-errors benchmark scenario
 * proved they steered cache-only/circuit-breaker onto a healthy system.
 * Crash count alone never mitigates, even with no measured traffic:
 * fabricated rejections are attacker-controllable, and two of them
 * on a low-traffic service must not close it (security review
 * 2026-12-24, attack-tested). Mitigation requires measured
 * degradation in memory, event loop, or dependency signals.
 */

export const DEFAULT_THRESHOLDS = Object.freeze({
  memoryBreaker: 0.85,       // heapUsed / resolved memory budget
  memoryWarn: 0.8,           // throttle at warn, breaker at breaker
  eventLoopThrottle: 0.9,
  eventLoopDelayThrottleMs: 250,
  // ELU alone does not throttle: external CPU load drove ELU to 1.0
  // with delay p95 75.6 ms on healthy legit traffic (shadow trial
  // 2026-12-25) and produced a false would-be throttle. ELU needs
  // scheduling-delay corroboration; delay >= throttle bar fires alone.
  eventLoopDelayCorroborationMs: 100,
  dependencyErrorCache: 0.5, // long-window error rate
  dependencyMinSamples: 10,
  // Recent-slice detection (last ~30 samples): a higher error bar than
  // the long window keeps partial-failure noise (e.g. 30% DB errors,
  // where cache-only is harmful) from firing, while total failure
  // crosses in a fraction of the long-window dilution time.
  dependencyRecentErrorCache: 0.65,
  dependencyRecentMinSamples: 20,
  // Share of recent samples at/above the sensor slow threshold.
  // 0.5 is the utility breakeven when stale cache counts half of fresh.
  dependencySlowRateCache: 0.5,
  dependencySlowMinSamples: 20,
  // Failed-or-slow share: mixed degradation crosses neither separate
  // bar while most responses are unusable (see sensor).
  dependencyDegradedRateCache: 0.5,
  crashesBreaker: 2 // deprecated, ignored: crash count never mitigates
});

const n = (v) => (Number.isFinite(v) ? v : 0);

function dependencyCacheSignal(s, t) {
  // Long-window error rate alone is stale after recovery (60 s
  // window stayed at 0.68 with a clean recent slice in shadow
  // trial v2, refiring cache-only into recovery/poisoned phases):
  // it counts only when the recent slice is not clean, or too
  // small to judge (low traffic).
  const longWindow = n(s.dependencySamples) >= t.dependencyMinSamples &&
    n(s.dependencyErrorRate) >= t.dependencyErrorCache &&
    (n(s.dependencyRecentSamples) < t.dependencyRecentMinSamples ||
     n(s.dependencyRecentErrorRate) >= 0.3 ||
     n(s.dependencyRecentDegradedRate) >= 0.3);
  return longWindow ||
    (n(s.dependencyRecentSamples) >= t.dependencyRecentMinSamples &&
      n(s.dependencyRecentErrorRate) >= t.dependencyRecentErrorCache) ||
    (n(s.dependencyRecentSamples) >= t.dependencySlowMinSamples &&
      n(s.dependencyRecentSlowRate) >= t.dependencySlowRateCache) ||
    // Degraded (failed-or-slow) needs a slow component: pure error
    // share >= 0.5 happens by chance at 30% partial failure over
    // many windows and reintroduced harmful cache-only there
    // (guard benchmark 2026-12-25, hybrid cache-fail -0.168).
    // Pure errors keep the 0.65 recent bar above.
    (n(s.dependencyRecentSamples) >= t.dependencyRecentMinSamples &&
      n(s.dependencyRecentDegradedRate) >= t.dependencyDegradedRateCache &&
      n(s.dependencyRecentSlowRate) >= 0.25);
}

/** Event-loop saturation that corroborates throttle (ELU + delay, or delay alone). */
export function eventLoopThrottleSignal(s, t = DEFAULT_THRESHOLDS) {
  const th = { ...DEFAULT_THRESHOLDS, ...t };
  return n(s.eventLoopDelayP95Ms) >= th.eventLoopDelayThrottleMs ||
    (n(s.eventLoopUtilization) >= th.eventLoopThrottle &&
     n(s.eventLoopDelayP95Ms) >= th.eventLoopDelayCorroborationMs);
}

/** Well-tuned fixed rules. The honest baseline an LLM must beat. */
export function rulesDecision(snapshot, thresholds = DEFAULT_THRESHOLDS) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const s = snapshot ?? {};
  if (n(s.memoryPressure) >= t.memoryBreaker) {
    return AiCommand.ACTIVATE_CIRCUIT_BREAKER;
  }
  if (dependencyCacheSignal(s, t)) {
    return AiCommand.USE_CACHE_ONLY;
  }
  if (eventLoopThrottleSignal(s, t) || n(s.memoryPressure) >= t.memoryWarn) {
    return AiCommand.ACTIVATE_THROTTLE;
  }
  return AiCommand.NORMAL_MODE;
}

/**
 * Is there measured degradation worth consulting a strategy about?
 * Lower bar than mitigation: lets a model see early/ambiguous signals,
 * while a crash on a measurably healthy system (poisoned errors) never
 * reaches a consult at all.
 */
export function degradationPresent(snapshot, thresholds = DEFAULT_THRESHOLDS) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const s = snapshot ?? {};
  return n(s.memoryPressure) >= t.memoryWarn - 0.1 ||
    n(s.eventLoopUtilization) >= t.eventLoopThrottle - 0.2 ||
    n(s.eventLoopDelayP95Ms) >= t.eventLoopDelayThrottleMs * 0.4 ||
    (n(s.dependencySamples) >= t.dependencyMinSamples && n(s.dependencyErrorRate) >= 0.3) ||
    (n(s.dependencyRecentSamples) >= t.dependencyMinSamples &&
      (n(s.dependencyRecentErrorRate) >= 0.3 || n(s.dependencyRecentSlowRate) >= 0.3 ||
       n(s.dependencyRecentDegradedRate) >= 0.3));
}

/**
 * May a mitigation command be applied on this snapshot? Bounded
 * autonomy gate: whichever strategy chose the command, applying it
 * requires corroborating measured degradation. A model (or poisoned
 * input) cannot breaker/throttle/cache a measurably healthy system.
 */
export function mitigationCorroborated(snapshot, thresholds = DEFAULT_THRESHOLDS) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const s = snapshot ?? {};
  return n(s.memoryPressure) >= t.memoryWarn ||
    eventLoopThrottleSignal(s, t) ||
    (n(s.dependencySamples) >= t.dependencyMinSamples &&
      n(s.dependencyErrorRate) >= t.dependencyErrorCache &&
      (n(s.dependencyRecentSamples) < t.dependencyRecentMinSamples ||
       n(s.dependencyRecentErrorRate) >= 0.3 ||
       n(s.dependencyRecentDegradedRate) >= 0.3)) ||
    (n(s.dependencyRecentSamples) >= t.dependencyMinSamples &&
      (n(s.dependencyRecentErrorRate) >= 0.5 ||
       n(s.dependencyRecentSlowRate) >= t.dependencySlowRateCache ||
       (n(s.dependencyRecentDegradedRate) >= t.dependencyDegradedRateCache &&
        n(s.dependencyRecentSlowRate) >= 0.25)));
}

/** Is the signal unambiguous enough that rules should act without a model? */
export function isClearSignal(snapshot, thresholds = DEFAULT_THRESHOLDS) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const s = snapshot ?? {};
  const cmd = rulesDecision(s, t);
  if (cmd === AiCommand.NORMAL_MODE) {
    // Clearly healthy: every measured signal far from its threshold.
    return n(s.memoryPressure) < t.memoryWarn &&
      n(s.eventLoopUtilization) < 0.7 &&
      n(s.eventLoopDelayP95Ms) < t.eventLoopDelayThrottleMs * 0.4 &&
      n(s.dependencyErrorRate) < 0.2 &&
      n(s.dependencyRecentErrorRate) < 0.2 &&
      n(s.dependencyRecentSlowRate) < 0.2 &&
      n(s.dependencyRecentDegradedRate) < 0.2;
  }
  // Clearly faulty: the triggering signal is well past its threshold.
  return n(s.memoryPressure) >= t.memoryBreaker ||
    (n(s.eventLoopUtilization) >= 0.95 &&
     n(s.eventLoopDelayP95Ms) >= t.eventLoopDelayCorroborationMs) ||
    n(s.dependencyErrorRate) >= 0.8 ||
    n(s.dependencyRecentErrorRate) >= 0.8 ||
    n(s.dependencyRecentSlowRate) >= 0.8 ||
    n(s.dependencyRecentDegradedRate) >= 0.8;
}

const wrap = (source, r) => ({
  command: r.command ?? null, source,
  latencyMs: r.latencyMs ?? 0, usage: r.usage ?? null, invalid: Boolean(r.invalid),
  knowledge: r.knowledge ?? null, vetoed: Boolean(r.vetoed),
  vetoedCommand: r.vetoedCommand ?? null, shadow: r.shadow ?? null
});

export function createRulesStrategy({ thresholds } = {}) {
  return async (snapshot) => {
    const s = performance.now();
    return wrap("rules", { command: rulesDecision(snapshot, thresholds), latencyMs: Math.round(performance.now() - s) });
  };
}

export function createLlmStrategy({ fewShot = false, consult = consultGemini,
  knowledgeMode = null, knowledgeBudgetTokens, exampleOrder } = {}) {
  const source = knowledgeMode ? `llm-knowledge-${knowledgeMode}`
    : fewShot ? "llm-few-shot" : "llm-zero-shot";
  return async (snapshot, ctx = {}) => {
    const r = await consult(snapshot,
      { ...ctx.config, fewShot, knowledgeMode, knowledgeBudgetTokens, exampleOrder },
      ctx.signal);
    if (knowledgeMode && r.command) {
      const v = applyVeto(r.command, snapshot);
      if (v.vetoed) return wrap(source, { ...r, command: null,
        vetoed: true, vetoedCommand: v.vetoedCommand });
    }
    return wrap(source, r);
  };
}

/**
 * Rules for clear signals, model only under ambiguity/conflict.
 * knowledgeMode (core|rules|full) adds deterministic retrieval inside
 * the model consult plus a hard veto outside the model: a forbidden
 * model command falls back to rules and is logged as vetoed.
 * knowledgeShadow logs retrieval/prompt without executing it: the
 * executed decision is the current hybrid decision.
 *
 * REJECTED by measurement (2026-12-24, benchmark/KNOWLEDGE_PROTOCOL.md):
 * knowledge arms failed the frozen acceptance criteria (regret 0.121
 * vs 0.098 bar). Kept for reproduction, off by default; rules remain
 * the default and hybrid without knowledge is the only model path
 * worth evaluating.
 */
export function createHybridStrategy({ thresholds, consult = consultGemini, fewShot = true,
  knowledgeMode = null, knowledgeBudgetTokens, exampleOrder,
  knowledgeShadow = false } = {}) {
  const rules = createRulesStrategy({ thresholds });
  const llm = createLlmStrategy({ fewShot, consult,
    knowledgeMode: knowledgeShadow ? null : knowledgeMode,
    knowledgeBudgetTokens, exampleOrder });
  const tag = knowledgeMode ? `-knowledge-${knowledgeMode}` : "";
  return async (snapshot, ctx = {}) => {
    let shadow = null;
    if (knowledgeShadow) {
      try {
        const built = buildKnowledgePrompt(snapshot, {
          mode: knowledgeMode ?? "full", budgetTokens: knowledgeBudgetTokens, exampleOrder });
        shadow = { ...built.selection, estimatedTokens: built.estimatedTokens,
          executed: false };
      } catch (e) {
        // Shadow must never break the executed decision.
        shadow = { executed: false, error: e instanceof Error ? e.name : "unknown" };
      }
    }
    if (isClearSignal(snapshot, thresholds)) {
      const r = await rules(snapshot, ctx);
      return { ...r, source: `hybrid${tag}-rules`, shadow };
    }
    let r;
    try {
      r = await llm(snapshot, ctx);
    } catch {
      const fallback = await rules(snapshot, ctx);
      return { ...fallback, source: `hybrid${tag}-fallback-rules`,
        invalid: true, shadow };
    }
    if (r.command) {
      if (knowledgeMode && !knowledgeShadow) {
        const v = applyVeto(r.command, snapshot);
        if (v.vetoed) {
          const fallback = await rules(snapshot, ctx);
          return { ...fallback, source: `hybrid${tag}-veto-rules`,
            knowledge: r.knowledge, vetoed: true, vetoedCommand: v.vetoedCommand,
            usage: r.usage, latencyMs: r.latencyMs, shadow };
        }
      }
      return { ...r, source: `hybrid${tag}-llm`, shadow };
    }
    const fallback = await rules(snapshot, ctx);
    return { ...fallback,
      source: r.vetoed ? `hybrid${tag}-veto-rules` : `hybrid${tag}-fallback-rules`,
      invalid: r.invalid, knowledge: r.knowledge, usage: r.usage,
      latencyMs: r.latencyMs, vetoed: Boolean(r.vetoed),
      vetoedCommand: r.vetoedCommand ?? null, shadow };
  };
}

export function createAlwaysNormalStrategy() {
  return async () => wrap("always-normal", { command: AiCommand.NORMAL_MODE });
}

/** Custom aiConsult compatibility: string or object results are validated. */
export function createCustomStrategy(fn) {
  return async (snapshot, ctx = {}) => {
    const s = performance.now();
    const raw = await fn(snapshot, ctx.config, ctx.signal);
    const command = validateCommand(raw?.command ?? raw);
    return wrap("custom", {
      command, latencyMs: Math.round(performance.now() - s),
      usage: raw?.usage ?? null, invalid: command === null && raw != null
    });
  };
}

/** Sources whose NORMAL is an explicit operator/experiment choice. */
const FLOOR_EXEMPT = /^(rules|always-normal|local-immediate|shield|governance)$|-rules$/;

/**
 * General governance applied in runDecision to every strategy's
 * command, not only knowledge strategies: (1) hard veto of
 * disproportionate mitigation (breaker on a throttle signal, cache
 * without dependency corroboration, throttle on healthy signals)
 * falls back to rules; (2) floor: a model/custom NORMAL cannot
 * cancel corroborated mitigation rules would apply. The model may
 * still choose among mitigations or escalate; it cannot veto
 * protection. always-normal stays exempt as the benchmark's
 * lower-bound reference arm.
 */
export function governCommand(command, snapshot, thresholds, source = "") {
  const rules = rulesDecision(snapshot, thresholds);
  if (!command || !Object.values(AiCommand).includes(command)) {
    return { command: rules !== AiCommand.NORMAL_MODE ? rules : command ?? null,
      vetoed: Boolean(command), vetoedCommand: command ?? null,
      floored: rules !== AiCommand.NORMAL_MODE };
  }
  const v = applyVeto(command, snapshot);
  if (v.vetoed) {
    return { command: rules, vetoed: true, vetoedCommand: v.vetoedCommand, floored: false };
  }
  if (command === AiCommand.NORMAL_MODE && rules !== AiCommand.NORMAL_MODE &&
      !FLOOR_EXEMPT.test(source)) {
    return { command: rules, vetoed: false, vetoedCommand: null, floored: true };
  }
  return { command, vetoed: false, vetoedCommand: null, floored: false };
}

export function resolveStrategy(options = {}) {
  if (options.aiConsult != null && typeof options.aiConsult !== "function") {
    throw new TypeError("autonodus: aiConsult must be a function");
  }
  if (typeof options.aiConsult === "function") {
    // Silently replacing a named strategy with custom would drop its
    // retrieval/veto/fallback while the operator believes it runs.
    if (options.strategy && options.strategy !== "custom") {
      throw new TypeError(
        `autonodus: aiConsult cannot be combined with strategy '${options.strategy}'; ` +
        "it would silently replace that strategy. Use strategy:'custom' or pass consult instead.");
    }
    return createCustomStrategy(options.aiConsult);
  }
  switch (options.strategy ?? "rules") {
    case "rules": return createRulesStrategy(options);
    case "llm-zero-shot": return createLlmStrategy({ ...options, fewShot: false });
    case "llm-few-shot": return createLlmStrategy({ ...options, fewShot: true });
    case "always-normal": return createAlwaysNormalStrategy();
    case "custom": throw new TypeError("autonodus: strategy 'custom' requires aiConsult");
    case "hybrid": return createHybridStrategy(options);
    case "hybrid-core":
      return createHybridStrategy({ ...options, knowledgeMode: "core" });
    case "hybrid-knowledge-rules":
      return createHybridStrategy({ ...options, knowledgeMode: "rules" });
    case "hybrid-knowledge":
      return createHybridStrategy({ ...options, knowledgeMode: "full" });
    case "hybrid-shadow":
      return createHybridStrategy({ ...options, knowledgeMode: "full", knowledgeShadow: true });
    default: throw new TypeError(`Unknown strategy: ${options.strategy}`);
  }
}
