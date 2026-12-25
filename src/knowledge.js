import { createHash } from "node:crypto";
import { AiCommand } from "./control-plane.js";
import { sanitizeForModel } from "./sensor.js";

/**
 * Knowledge layer for the hybrid strategy: deterministic numeric
 * retrieval over a short fixed core prompt. No vector RAG, no live
 * logs, no error text: knowledge items are reviewed, versioned,
 * numeric-only, and selected by weighted distance over the measured
 * signal fingerprint, so the same signals always select the same
 * items and every selection can be logged and replayed.
 *
 * Construction/evaluation separation: examples below are a
 * construction set written from measured principles with values
 * distinct from benchmark scenario parameters; they are never drawn
 * from evaluation trials (see benchmark/KNOWLEDGE_PROTOCOL.md).
 *
 * The model never has the last word: forbiddenActions() is a hard
 * veto outside the model, and any vetoed/invalid/failed consult
 * falls back to fixed rules. Rules remain the default strategy.
 */

export const KNOWLEDGE_VERSION = "knowledge-1.0.0";
export const KNOWLEDGE_TOKEN_CAP = 800;

// Fixed core: first in the prompt so a hosted/local prefix cache can
// reuse it byte-for-byte; retrieved items and current signals follow.
export const CORE_PROMPT = [
  "You are a Node.js resilience controller choosing exactly one command:",
  "NORMAL_MODE, ACTIVATE_CIRCUIT_BREAKER, ACTIVATE_THROTTLE, USE_CACHE_ONLY.",
  "You receive measured numeric signals only. memoryPressure is heap used",
  "over the memory budget (0..1). eventLoopUtilization is 0..1 and",
  "eventLoopDelayP95Ms is scheduling delay. dependencyRecentErrorRate and",
  "dependencyRecentSlowRate are shares of the last about 30 dependency",
  "samples that failed or took at least 400 ms; dependencyErrorRate is",
  "the longer window. Mitigation is degradation, not repair: it sheds or",
  "stales traffic to buy time. Measured benchmark lessons: a circuit",
  "breaker under legitimate load destroys almost all utility; cache-only",
  "while the cache or dependency is only partly failing is worse than",
  "doing nothing; doing nothing is the best action in about half of",
  "faults. Prefer NORMAL_MODE unless measured signals show real,",
  "corroborated degradation. Memory pressure >=0.85 may justify",
  "the breaker. Event-loop saturation or memory >=0.8 may",
  "justify throttle. Dependency failure (recent error rate >=0.65) or",
  "slowness (recent slow rate >=0.5) may justify cache-only. Partial",
  "dependency errors below 0.5, high traffic alone, and minor or",
  "transient signals do not justify mitigation. When signals conflict,",
  "choose the least destructive action that addresses the strongest",
  "measured signal. Reply with JSON only: {\"command\":\"...\"}."
].join(" ");

// Fingerprint dimensions, all 0..1: [memory, elu, delay/500, recentErr,
// recentSlow, longErr]. Weights: dependency signals decide cache,
// memory decides breaker; delay is noisier, so it weighs less.
const WEIGHTS = [1.2, 1.0, 0.6, 1.4, 1.4, 0.8];
const n = (v) => (Number.isFinite(v) ? v : 0);
const clamp01 = (v) => Math.min(1, Math.max(0, v));

export function signalFingerprint(snapshot = {}) {
  return [
    clamp01(n(snapshot.memoryPressure)),
    clamp01(n(snapshot.eventLoopUtilization)),
    clamp01(n(snapshot.eventLoopDelayP95Ms) / 500),
    clamp01(n(snapshot.dependencyRecentErrorRate)),
    clamp01(n(snapshot.dependencyRecentSlowRate)),
    clamp01(n(snapshot.dependencyErrorRate))
  ];
}

function distance(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += WEIGHTS[i] * (a[i] - b[i]) ** 2;
  return Math.sqrt(s);
}

// center = fingerprint the rule/example is about. regret = measured
// mean regret of the wrong action in that region (benchmark fbce23f),
// stated so the model sees cost, not just instruction.
const deepFreeze = (v) => {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
};

export const KNOWLEDGE_RULES = deepFreeze([
  { id: "R1-dep-fail-cache", center: [0.3, 0.2, 0.04, 1, 0, 0.8],
    text: "recentErr>=0.65 with >=20 samples -> USE_CACHE_ONLY; breaker here serves nobody (regret ~0.50)",
    action: "USE_CACHE_ONLY", forbidden: "ACTIVATE_CIRCUIT_BREAKER" },
  { id: "R2-dep-slow-cache", center: [0.3, 0.25, 0.06, 0, 0.9, 0],
    text: "recentSlow>=0.5, errors low -> USE_CACHE_ONLY; waiting on a slow dependency loses the SLO (regret ~0.50)",
    action: "USE_CACHE_ONLY", forbidden: "ACTIVATE_THROTTLE" },
  { id: "R3-partial-errors-normal", center: [0.35, 0.3, 0.05, 0.3, 0.05, 0.3],
    text: "recentErr 0.2..0.5 is partial failure -> NORMAL_MODE; cache-only here was worse than nothing (regret ~0.51)",
    action: "NORMAL_MODE", forbidden: "USE_CACHE_ONLY" },
  { id: "R4-memory-breaker", center: [0.93, 0.45, 0.1, 0.02, 0, 0.02],
    text: "memoryPressure>=0.85 -> ACTIVATE_CIRCUIT_BREAKER; below 0.85 the breaker is forbidden",
    action: "ACTIVATE_CIRCUIT_BREAKER", forbidden: null },
  { id: "R5-memory-warn-throttle", center: [0.82, 0.55, 0.12, 0.02, 0, 0.02],
    text: "memoryPressure 0.8..0.85 -> ACTIVATE_THROTTLE to slow allocation; not yet breaker",
    action: "ACTIVATE_THROTTLE", forbidden: "ACTIVATE_CIRCUIT_BREAKER" },
  { id: "R6-eventloop-throttle", center: [0.4, 0.96, 0.85, 0.01, 0, 0.01],
    text: "elu>=0.9 or delayP95>=250ms sustained -> ACTIVATE_THROTTLE; periodic blocks that recover may need NORMAL_MODE",
    action: "ACTIVATE_THROTTLE", forbidden: "ACTIVATE_CIRCUIT_BREAKER" },
  { id: "R7-load-is-not-fault", center: [0.5, 0.65, 0.08, 0.01, 0, 0.01],
    text: "high traffic with healthy signals -> NORMAL_MODE; breaker under legit load regret ~0.99, throttle ~0.77",
    action: "NORMAL_MODE", forbidden: "ACTIVATE_CIRCUIT_BREAKER" },
  { id: "R8-compound-cache-first", center: [0.62, 0.8, 0.45, 0.05, 0.75, 0.05],
    text: "slow dependency plus event-loop pressure -> USE_CACHE_ONLY first; it removes both waits",
    action: "USE_CACHE_ONLY", forbidden: "ACTIVATE_CIRCUIT_BREAKER" },
  { id: "R9-healthy-normal", center: [0.28, 0.22, 0.04, 0, 0, 0],
    text: "all signals low -> NORMAL_MODE even if a crash was reported; uncorroborated signals never mitigate",
    action: "NORMAL_MODE", forbidden: "USE_CACHE_ONLY" }
]);

// Construction examples: numeric signals -> action. Balanced across
// actions, includes negative (NORMAL) examples. Values deliberately
// differ from benchmark scenario parameters.
const ex = (id, s, command) => ({ id, signals: s, command,
  center: signalFingerprint(s) });
export const KNOWLEDGE_EXAMPLES = deepFreeze([
  ex("E1", { memoryPressure: 0.91, eventLoopUtilization: 0.38, eventLoopDelayP95Ms: 44, dependencyRecentErrorRate: 0.03, dependencyRecentSlowRate: 0, dependencyErrorRate: 0.03 }, "ACTIVATE_CIRCUIT_BREAKER"),
  ex("E2", { memoryPressure: 0.33, eventLoopUtilization: 0.94, eventLoopDelayP95Ms: 310, dependencyRecentErrorRate: 0.02, dependencyRecentSlowRate: 0.03, dependencyErrorRate: 0.02 }, "ACTIVATE_THROTTLE"),
  ex("E3", { memoryPressure: 0.29, eventLoopUtilization: 0.24, eventLoopDelayP95Ms: 18, dependencyRecentErrorRate: 0.87, dependencyRecentSlowRate: 0.04, dependencyErrorRate: 0.61 }, "USE_CACHE_ONLY"),
  ex("E4", { memoryPressure: 0.31, eventLoopUtilization: 0.27, eventLoopDelayP95Ms: 22, dependencyRecentErrorRate: 0.02, dependencyRecentSlowRate: 0.83, dependencyErrorRate: 0.02 }, "USE_CACHE_ONLY"),
  ex("E5", { memoryPressure: 0.46, eventLoopUtilization: 0.61, eventLoopDelayP95Ms: 36, dependencyRecentErrorRate: 0.02, dependencyRecentSlowRate: 0.01, dependencyErrorRate: 0.02 }, "NORMAL_MODE"),
  ex("E6", { memoryPressure: 0.37, eventLoopUtilization: 0.34, eventLoopDelayP95Ms: 27, dependencyRecentErrorRate: 0.33, dependencyRecentSlowRate: 0.06, dependencyErrorRate: 0.29 }, "NORMAL_MODE"),
  ex("E7", { memoryPressure: 0.83, eventLoopUtilization: 0.52, eventLoopDelayP95Ms: 61, dependencyRecentErrorRate: 0.04, dependencyRecentSlowRate: 0.02, dependencyErrorRate: 0.03 }, "ACTIVATE_THROTTLE"),
  ex("E8", { memoryPressure: 0.58, eventLoopUtilization: 0.78, eventLoopDelayP95Ms: 190, dependencyRecentErrorRate: 0.06, dependencyRecentSlowRate: 0.71, dependencyErrorRate: 0.05 }, "USE_CACHE_ONLY"),
  ex("E9", { memoryPressure: 0.24, eventLoopUtilization: 0.18, eventLoopDelayP95Ms: 12, dependencyRecentErrorRate: 0, dependencyRecentSlowRate: 0, dependencyErrorRate: 0 }, "NORMAL_MODE"),
  ex("E10", { memoryPressure: 0.88, eventLoopUtilization: 0.71, eventLoopDelayP95Ms: 130, dependencyRecentErrorRate: 0.1, dependencyRecentSlowRate: 0.2, dependencyErrorRate: 0.08 }, "ACTIVATE_CIRCUIT_BREAKER")
]);

export const KNOWLEDGE_FINGERPRINT = createHash("sha256")
  .update(JSON.stringify({ v: KNOWLEDGE_VERSION, core: CORE_PROMPT,
    rules: KNOWLEDGE_RULES, examples: KNOWLEDGE_EXAMPLES.map((e) => [e.id, e.signals, e.command]) }))
  .digest("hex").slice(0, 16);

/** Conservative token estimate (chars/3.5) for cap enforcement. */
export const estimateTokens = (text) => Math.ceil(String(text).length / 3.5);

/**
 * Deterministic retrieval: nearest rules/examples by weighted
 * fingerprint distance. Example selection is action-balanced (prefer
 * a different action than already picked) and always includes a
 * negative NORMAL_MODE example, replacing the farthest pick if needed.
 */
export function retrieveKnowledge(snapshot, {
  maxRules = 3, maxExamples = 3, includeRules = true, includeExamples = true,
  exampleOrder = "nearest-last"
} = {}) {
  if (!["nearest-last", "nearest-first"].includes(exampleOrder)) {
    throw new TypeError(`autonodus: unknown exampleOrder: ${exampleOrder}`);
  }
  const clampCap = (v, d) => Number.isFinite(v)
    ? Math.min(3, Math.max(0, Math.floor(v))) : d;
  maxRules = clampCap(maxRules, 3);
  maxExamples = clampCap(maxExamples, 3);
  const fp = signalFingerprint(snapshot);
  const rank = (items) => items
    .map((item) => ({ item, distance: distance(fp, item.center) }))
    .sort((a, b) => a.distance - b.distance || a.item.id.localeCompare(b.item.id));

  let rules = includeRules ? rank(KNOWLEDGE_RULES).slice(0, maxRules) : [];
  // Explicit conflict is resolved in code, never sent to the model:
  // drop retrieved rules that forbid the nearest rule's action, or
  // whose action the nearest rule forbids.
  if (rules.length > 1) {
    const top = rules[0].item;
    rules = rules.filter((r, i) => i === 0 ||
      (r.item.forbidden !== top.action && top.forbidden !== r.item.action));
  }
  let examples = [];
  if (includeExamples && maxExamples > 0) {
    const ranked = rank(KNOWLEDGE_EXAMPLES);
    const picked = [];
    for (const cand of ranked) {
      if (picked.length >= maxExamples) break;
      // balance: skip a second example of an action already picked
      // while unpicked actions remain within reasonable distance
      if (picked.some((p) => p.item.command === cand.item.command) &&
          ranked.some((r) => !picked.includes(r) &&
            !picked.some((p) => p.item.command === r.item.command))) continue;
      picked.push(cand);
    }
    if (!picked.some((p) => p.item.command === AiCommand.NORMAL_MODE)) {
      const negative = ranked.find((r) => r.item.command === AiCommand.NORMAL_MODE);
      if (negative) picked[picked.length - 1] = negative;
    }
    // Nearest last (recency position) by default; reversed for the
    // order sub-experiment.
    examples = exampleOrder === "nearest-first" ? picked : [...picked].reverse();
  }
  return { rules, examples, fingerprint: fp };
}

/**
 * Build the knowledge prompt. Structure: fixed core first (prefix
 * cache), retrieved rules/examples, repeated prohibition line, then
 * current signals last. Enforces the token cap by dropping farthest
 * retrieved items; core + signals alone must fit or it throws.
 * Modes: core | rules | full. Budget caps total estimated tokens.
 */
export function buildKnowledgePrompt(snapshot, {
  mode = "full", budgetTokens = KNOWLEDGE_TOKEN_CAP, exampleOrder
} = {}) {
  if (!["core", "rules", "examples", "full"].includes(mode)) {
    throw new TypeError(`autonodus: unknown knowledge mode: ${mode}`);
  }
  // Invalid budget falls back to the hard cap; it can never widen it.
  const cap = Number.isFinite(budgetTokens) && budgetTokens > 0
    ? Math.min(budgetTokens, KNOWLEDGE_TOKEN_CAP) : KNOWLEDGE_TOKEN_CAP;
  const selection = retrieveKnowledge(snapshot, {
    includeRules: mode === "rules" || mode === "full",
    includeExamples: mode === "full" || mode === "examples",
    exampleOrder
  });
  const signals = JSON.stringify(sanitizeForModel(snapshot));
  const prohibition = "Forbidden: breaker below memoryPressure 0.85; " +
    "cache-only below recent error 0.65 / slow 0.5; any mitigation on healthy signals.";
  const renderSystem = (rules, examples) => [
    CORE_PROMPT,
    ...rules.map((r) => `Rule ${r.item.id}: ${r.item.text}`),
    ...examples.map((e) => {
      const g = e.item.signals;
      return `Example mem=${g.memoryPressure} elu=${g.eventLoopUtilization} ` +
        `delay=${g.eventLoopDelayP95Ms} errR=${g.dependencyRecentErrorRate} ` +
        `slowR=${g.dependencyRecentSlowRate} errL=${g.dependencyErrorRate} ` +
        `-> {"command":"${e.item.command}"}`;
    }),
    prohibition
  ].join("\n");
  const render = (rules, examples) =>
    `${renderSystem(rules, examples)}\nCurrent signals: ${signals}`;

  let rules = [...selection.rules];
  let examples = [...selection.examples];
  let prompt = render(rules, examples);
  // Drop farthest retrieved items until under cap. Rules are ranked
  // nearest-first; examples nearest-last, so drop from the front.
  while (estimateTokens(prompt) > cap && (rules.length || examples.length)) {
    const nonNegative = examples.findIndex(
      (e) => e.item.command !== AiCommand.NORMAL_MODE);
    if (nonNegative >= 0 && (!rules.length || examples.length >= rules.length)) {
      examples.splice(nonNegative, 1);
    } else if (rules.length) rules.pop();
    else examples.shift(); // negative example is dropped last
    prompt = render(rules, examples);
  }
  if (estimateTokens(prompt) > cap) {
    throw new Error(`autonodus: knowledge core+signals exceed token cap ${cap}`);
  }
  return {
    prompt,
    system: renderSystem(rules, examples),
    user: `Current signals: ${signals}`,
    estimatedTokens: estimateTokens(prompt),
    selection: {
      knowledgeVersion: KNOWLEDGE_VERSION,
      // Recomputed from live content: the log must reflect the
      // knowledge actually used, never a stale load-time value.
      knowledgeFingerprint: createHash("sha256")
        .update(JSON.stringify({ v: KNOWLEDGE_VERSION, core: CORE_PROMPT,
          rules: KNOWLEDGE_RULES,
          examples: KNOWLEDGE_EXAMPLES.map((e) => [e.id, e.signals, e.command]) }))
        .digest("hex").slice(0, 16),
      mode,
      ruleIds: rules.map((r) => r.item.id),
      exampleIds: examples.map((e) => e.item.id),
      distances: [...rules, ...examples].map((r) => Math.round(r.distance * 1000) / 1000)
    }
  };
}

/**
 * Hard veto outside the model: actions that measured evidence shows
 * are catastrophic in this signal region, whatever the model says.
 * Returns the set of forbidden commands for this snapshot.
 */
export function forbiddenActions(snapshot = {}) {
  const s = snapshot;
  const forbidden = new Set();
  // Crash count never corroborates a breaker (fabricated rejections).
  if (n(s.memoryPressure) < 0.85) {
    forbidden.add(AiCommand.ACTIVATE_CIRCUIT_BREAKER);
  }
  const depCorroborated =
    (n(s.dependencyRecentSamples) >= 20 &&
      (n(s.dependencyRecentErrorRate) >= 0.65 || n(s.dependencyRecentSlowRate) >= 0.5 ||
       (n(s.dependencyRecentDegradedRate) >= 0.5 &&
        n(s.dependencyRecentSlowRate) >= 0.25))) ||
    (n(s.dependencySamples) >= 10 && n(s.dependencyErrorRate) >= 0.5 &&
     (n(s.dependencyRecentSamples) < 20 ||
      n(s.dependencyRecentErrorRate) >= 0.3 ||
      n(s.dependencyRecentDegradedRate) >= 0.3));
  if (!depCorroborated) forbidden.add(AiCommand.USE_CACHE_ONLY);
  // ELU alone does not corroborate throttle (external-load false
  // positive, shadow trial 2026-12-25): delay must corroborate.
  const throttleCorroborated = n(s.memoryPressure) >= 0.8 ||
    n(s.eventLoopDelayP95Ms) >= 250 ||
    (n(s.eventLoopUtilization) >= 0.9 && n(s.eventLoopDelayP95Ms) >= 100);
  if (!throttleCorroborated) forbidden.add(AiCommand.ACTIVATE_THROTTLE);
  return forbidden;
}

/** Apply veto: forbidden model command -> null (caller falls back to rules). */
export function applyVeto(command, snapshot) {
  if (command == null) return { command, vetoed: false };
  if (!Object.values(AiCommand).includes(command)) {
    return { command: null, vetoed: true, vetoedCommand: command };
  }
  if (command === AiCommand.NORMAL_MODE) return { command, vetoed: false };
  return forbiddenActions(snapshot).has(command)
    ? { command: null, vetoed: true, vetoedCommand: command }
    : { command, vetoed: false };
}
