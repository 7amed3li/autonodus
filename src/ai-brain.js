import { AiCommand } from "./control-plane.js";
import { sanitizeForModel } from "./sensor.js";
import { buildKnowledgePrompt } from "./knowledge.js";

const ALLOWED = new Set(Object.values(AiCommand));
export const DEFAULT_MODEL = "gemini-2.0-flash";

const BASE_RULES = [
  "You are a Node.js resilience controller. You receive measured numeric diagnostics only.",
  "Choose exactly one command: NORMAL_MODE, ACTIVATE_CIRCUIT_BREAKER, ACTIVATE_THROTTLE, USE_CACHE_ONLY.",
  "memoryPressure is heapUsed / memoryBudgetMB (0..1). dependencyRecentErrorRate and",
  "dependencyRecentSlowRate are shares of the last ~30 dependency samples that failed or",
  "were slow (>=400 ms). Mitigation on a healthy system is harmful: prefer NORMAL_MODE",
  "unless measured signals show real degradation.",
  "Prefer CIRCUIT_BREAKER for severe memory pressure (>=0.85),",
  "THROTTLE for event-loop saturation or memory warning (>=0.8),",
  "CACHE_ONLY for dependency failure or slowness (recent error/slow rate >=0.5),",
  "NORMAL_MODE for minor, transient, or uncorroborated signals."
].join("\n");

const deepFreeze = (v) => {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
};

export const FEW_SHOT_EXAMPLES = deepFreeze([
  { input: { trigger: "monitor", memoryPressure: 0.93, eventLoopUtilization: 0.4, eventLoopDelayP95Ms: 30, dependencyErrorRate: 0.02, dependencyRecentErrorRate: 0, dependencyRecentSlowRate: 0 },
    command: "ACTIVATE_CIRCUIT_BREAKER" },
  { input: { trigger: "monitor", memoryPressure: 0.35, eventLoopUtilization: 0.97, eventLoopDelayP95Ms: 420, dependencyErrorRate: 0.01, dependencyRecentErrorRate: 0, dependencyRecentSlowRate: 0 },
    command: "ACTIVATE_THROTTLE" },
  { input: { trigger: "monitor", memoryPressure: 0.3, eventLoopUtilization: 0.2, eventLoopDelayP95Ms: 15, dependencyErrorRate: 0.8, dependencyRecentErrorRate: 1, dependencyRecentSlowRate: 0 },
    command: "USE_CACHE_ONLY" },
  { input: { trigger: "monitor", memoryPressure: 0.3, eventLoopUtilization: 0.25, eventLoopDelayP95Ms: 20, dependencyErrorRate: 0, dependencyRecentErrorRate: 0, dependencyRecentSlowRate: 0.9, dependencyRecentP95Ms: 700 },
    command: "USE_CACHE_ONLY" },
  { input: { trigger: "crash", memoryPressure: 0.25, eventLoopUtilization: 0.15, eventLoopDelayP95Ms: 10, dependencyErrorRate: 0, dependencyRecentErrorRate: 0, dependencyRecentSlowRate: 0 },
    command: "NORMAL_MODE" },
  // Negative example: high traffic alone is not a fault.
  { input: { trigger: "monitor", memoryPressure: 0.5, eventLoopUtilization: 0.6, eventLoopDelayP95Ms: 40, dependencyErrorRate: 0.01, dependencyRecentErrorRate: 0, dependencyRecentSlowRate: 0 },
    command: "NORMAL_MODE" }
]);

export function buildPrompt({ fewShot = false, knowledgeMode = null,
  knowledgeBudgetTokens, exampleOrder, snapshot = null } = {}) {
  if (knowledgeMode) {
    return buildKnowledgePrompt(snapshot ?? {}, {
      mode: knowledgeMode, budgetTokens: knowledgeBudgetTokens, exampleOrder
    }).prompt;
  }
  if (!fewShot) return BASE_RULES;
  const shots = FEW_SHOT_EXAMPLES
    .map((e) => `Input: ${JSON.stringify(e.input)}\nOutput: {"command":"${e.command}"}`)
    .join("\n");
  return `${BASE_RULES}\n\nExamples:\n${shots}`;
}

/** Strict output validation, shared by every strategy. */
export function validateCommand(value) {
  if (typeof value === "string") return ALLOWED.has(value) ? value : null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "command") return null;
  return ALLOWED.has(value.command) ? value.command : null;
}

/**
 * Consult Gemini. Fixes vs 1.0.1: API key in x-goog-api-key header (never
 * in the URL), only measured numeric diagnostics are sent (no raw error
 * text, category, code or crash count => no prompt injection via
 * error messages or fabricated crash signals), structured JSON output
 * with a schema, pinned/configurable model, usage metadata returned.
 * @returns {Promise<{command:string|null, usage:object|null, latencyMs:number, invalid:boolean}>}
 */
export async function consultGemini(snapshot, config = {}, abortSignal) {
  const started = performance.now();
  let knowledge = null;
  const done = (command, usage = null, invalid = false) =>
    ({ command, usage, latencyMs: Math.round(performance.now() - started), invalid,
       knowledge: knowledge?.selection ?? null });

  if (!config.geminiApiKey) return done(null);
  const model = config.model ?? DEFAULT_MODEL;
  // Model is a single path segment; encode it so a crafted model
  // name cannot rewrite the request path.
  const endpoint = config.endpoint ??
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  // The API key must never travel to an unapproved host: custom
  // endpoints require explicit opt-in, https (http only on
  // localhost for a local model server).
  if (config.endpoint) {
    let url = null;
    try { url = new URL(config.endpoint); } catch { /* invalid below */ }
    const googleHost = url?.protocol === "https:" &&
      url.hostname === "generativelanguage.googleapis.com";
    const localHttp = url?.protocol === "http:" &&
      ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
    const approved = googleHost ||
      (config.allowCustomEndpoint === true && (url?.protocol === "https:" || localHttp));
    if (!approved) return done(null, null, true);
  }
  const fetchImpl = config.fetchImpl ?? fetch;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("timeout")), config.timeoutMs ?? 4000);
  timeout.unref?.();
  const forward = () => controller.abort(abortSignal?.reason ?? new Error("aborted"));
  if (abortSignal) {
    if (abortSignal.aborted) forward();
    else abortSignal.addEventListener("abort", forward, { once: true });
  }

  try {
    knowledge = config.knowledgeMode
      ? buildKnowledgePrompt(snapshot, { mode: config.knowledgeMode,
          budgetTokens: config.knowledgeBudgetTokens, exampleOrder: config.exampleOrder })
      : null;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      // Never follow redirects with the API key header attached.
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": config.geminiApiKey
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: knowledge
          ? [{ text: knowledge.prompt }]
          : [
            { text: buildPrompt({ fewShot: Boolean(config.fewShot) }) },
            { text: JSON.stringify(sanitizeForModel(snapshot)) }
          ] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: { command: { type: "STRING", enum: [...ALLOWED] } },
            required: ["command"]
          }
        }
      }),
      signal: controller.signal
    });
    if (!response.ok) return done(null);
    const data = await response.json();
    const text = data?.candidates?.[0]?.content?.parts?.find((p) => typeof p?.text === "string")?.text;
    const usage = data?.usageMetadata ?? null;
    if (typeof text !== "string") return done(null, usage, true);
    let parsed;
    try { parsed = JSON.parse(text); } catch { return done(null, usage, true); }
    const command = validateCommand(parsed);
    return done(command, usage, command === null);
  } catch {
    return done(null);
  } finally {
    clearTimeout(timeout);
    abortSignal?.removeEventListener?.("abort", forward);
  }
}
