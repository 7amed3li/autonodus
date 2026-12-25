/**
 * SIMULATED model consult. There is NO real Gemini key in this environment,
 * so LLM strategies are exercised through this documented simulator ONLY.
 * Results produced with it are conditional on these assumptions and must
 * never be reported as real-model results. To run the real model instead,
 * set AUTONODUS_GEMINI_KEY and pass --real to benchmark/run.js; the same
 * protocol then calls Gemini through src/ai-brain.js.
 *
 * Simulator assumptions (conditional illustration, not measurement):
 * accuracy here means agreement with the rules command. That definition
 * is circular as a test of beating rules; benchmark/sensitivity.js
 * redefines accuracy as oracle-action selection and sweeps it with
 * latency from the raw matrix.
 * - decision: with probability `accuracy` it returns the same command the
 *   fixed rules choose on the sanitized snapshot; otherwise a uniformly
 *   random other command from the enum. Zero-shot accuracy 0.75,
 *   few-shot 0.85 (few-shot > zero-shot is the direction reported by
 *   Zhang et al. FSE 2024 and Szandala ICCS 2025; magnitudes are assumed).
 * - latency: lognormal-ish, median 700 ms, clamped 250..2500 ms
 *   (RCACopilot reports ~4.2 s for a full diagnosis pipeline; a single
 *   enum classification call is assumed faster; this is an assumption).
 * - usage: fixed token counts per call (zero-shot 420 in / 12 out,
 *   few-shot 780 in / 12 out). Money cost is computed in analysis from an
 *   explicitly stated price assumption, never asserted as a vendor price.
 * - failure mode (model-failure scenario): consult returns invalid output
 *   or times out, exercising fallback paths.
 * - knowledge arms: accuracy per knowledgeMode is read from
 *   results/knowledge-offline.json (measured offline real-model
 *   accuracy per arm) when present; otherwise it defaults to the
 *   few-shot accuracy, i.e. NO assumed knowledge benefit. Latency
 *   median scales with estimated prompt tokens relative to few-shot.
 *   Selection metadata comes from the real retrieval code.
 */
import { readFileSync, existsSync } from "node:fs";
import { AiCommand } from "../../src/control-plane.js";
import { rulesDecision } from "../../src/strategies.js";
import { buildKnowledgePrompt } from "../../src/knowledge.js";

function measuredAccuracy() {
  const path = new URL("../results/knowledge-offline.json", import.meta.url).pathname;
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return Object.fromEntries(Object.entries(data.arms ?? {})
      .map(([arm, r]) => [arm, r.accuracy]));
  } catch { return {}; }
}
const MEASURED = measuredAccuracy();

const COMMANDS = Object.values(AiCommand);

// Deterministic seeded RNG so simulated runs are reproducible.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createSimConsult({ seed = 1, failureMode = null } = {}) {
  const rng = mulberry32(seed);
  return async (snapshot, config = {}) => {
    const fewShot = Boolean(config.fewShot);
    const knowledge = config.knowledgeMode
      ? buildKnowledgePrompt(snapshot, { mode: config.knowledgeMode,
          budgetTokens: config.knowledgeBudgetTokens, exampleOrder: config.exampleOrder })
      : null;
    const started = performance.now();
    // median 700ms: exp(normal-ish) via sum of uniforms
    const u = (rng() + rng() + rng()) / 3; // ~normal around 0.5
    const tokenScale = knowledge ? knowledge.estimatedTokens / 780 : 1;
    const latency = Math.min(4000, Math.max(250,
      Math.round(700 * tokenScale * Math.exp((u - 0.5) * 1.6))));
    await new Promise((r) => setTimeout(r, latency));
    const usage = {
      promptTokenCount: knowledge ? knowledge.estimatedTokens : fewShot ? 780 : 420,
      candidatesTokenCount: 12,
      simulated: true
    };
    const latencyMs = Math.round(performance.now() - started);
    const knowledgeMeta = knowledge?.selection ?? null;
    if (failureMode === "invalid")
      return { command: null, usage, latencyMs, invalid: true, knowledge: knowledgeMeta };
    if (failureMode === "timeout") {
      await new Promise((r) => setTimeout(r, 3000));
      return { command: null, usage, latencyMs: Math.round(performance.now() - started), invalid: false, knowledge: knowledgeMeta };
    }
    const arm = config.knowledgeMode ? `hybrid-knowledge-${config.knowledgeMode}` : null;
    // Same-model fairness: when offline measurements exist, the
    // current-hybrid (few-shot) arm also uses its measured accuracy,
    // not the hosted-model assumption.
    const accuracy = arm && Number.isFinite(MEASURED[arm])
      ? Math.min(0.99, Math.max(0.05, MEASURED[arm]))
      : fewShot && Number.isFinite(MEASURED.hybrid)
        ? Math.min(0.99, Math.max(0.05, MEASURED.hybrid))
        : fewShot ? 0.85 : 0.75;
    const ruleCmd = rulesDecision(snapshot);
    let command = ruleCmd;
    if (rng() > accuracy) {
      const others = COMMANDS.filter((c) => c !== ruleCmd);
      command = others[Math.floor(rng() * others.length)];
    }
    return { command, usage, latencyMs, invalid: false, knowledge: knowledgeMeta };
  };
}
