/**
 * Real local open-source model consult: Qwen2.5-1.5B-Instruct GGUF Q4_K_M
 * (Apache-2.0) served by benchmark/model-server.py via llama-cpp-python on
 * CPU. Same prompt and sanitized input as the Gemini path; same strict
 * output validation. Cost is local compute only (no API fee); latency and
 * token counts are measured, not assumed.
 */
import { buildPrompt, validateCommand } from "../../src/ai-brain.js";
import { buildKnowledgePrompt } from "../../src/knowledge.js";
import { sanitizeForModel } from "../../src/sensor.js";

export function createLocalConsult({ port = 11435, timeoutMs = 30000 } = {}) {
  return async (snapshot, config = {}) => {
    const started = performance.now();
    const knowledge = config.knowledgeMode
      ? buildKnowledgePrompt(snapshot, { mode: config.knowledgeMode,
          budgetTokens: config.knowledgeBudgetTokens, exampleOrder: config.exampleOrder })
      : null;
    const done = (command, usage = null, invalid = false) =>
      ({ command, usage, latencyMs: Math.round(performance.now() - started), invalid,
         knowledge: knowledge?.selection ?? null });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/consult`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(knowledge
          ? { system: knowledge.system, user: knowledge.user }
          : {
            system: buildPrompt({ fewShot: Boolean(config.fewShot) }),
            user: JSON.stringify(sanitizeForModel(snapshot))
          }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) return done(null, data?.usage ?? null, false);
      let parsed;
      try { parsed = JSON.parse(data.text); } catch { return done(null, data.usage, true); }
      const command = validateCommand(parsed);
      return done(command, data.usage, command === null);
    } catch {
      return done(null);
    }
  };
}
