# Knowledge-layer protocol (stage 0, written before implementation and before any knowledge result)

Date: 2026-12-24. Base commit: fbce23f (rules mean regret 0.061, hybrid
0.135, simulated matrix; local Qwen2.5-1.5B consult p50 4,903 ms).

## Architecture under test

Deterministic numeric retrieval (tags + weighted distance over the
measured signal fingerprint) over a short fixed core prompt
(300-400 tokens), inside the hybrid strategy only, hard veto outside
the model, zero dependencies, rules remain the default. No vector
RAG, no live logs, no error text in knowledge. Knowledge items are
reviewed, versioned, fingerprinted, numeric-only.

## Ambiguous vs clear (defined from signal structure, not outcomes)

Ambiguous scenarios (conflicting, partial, periodic, or
duration-unknown signals at decision time): dep-slow, cache-fail,
bad-deploy, transient, eventloop-block, compound.
Clear scenarios: dep-fail, legit-load, abusive-client, memory-leak,
poisoned-errors, model-failure.

## Construction / evaluation separation

Knowledge examples are a construction set written from measured
principles with signal values distinct from benchmark scenario
parameters. They are never drawn from evaluation trials. Offline
snapshot evaluation uses a held-out generated set (fixed seed,
different values) labelled by a ground-truth policy whose thresholds
differ slightly from the rules thresholds. Benchmark evaluation is
the same 12 injected-fault scenarios as fbce23f. Knowledge version
and fingerprint are frozen before evaluation runs.

## Arms (same 12 scenarios, same protocol, paired seeds)

1. rules (reference 0.061)
2. hybrid (current, reference 0.135)
3. hybrid-core (fixed core prompt only)
4. hybrid-knowledge-rules (core + retrieved rules, no examples)
5. hybrid-knowledge (core + retrieved rules + retrieved examples)

Sub-experiments (offline held-out snapshots, real local model):
knowledge budget 0/200/400/800 tokens; example order normal vs
reversed; rules without examples vs examples without rules (arms
3-5 cover the last). Shadow mode (stage 2) logs retrieval and the
would-be prompt without executing the knowledge decision.

Simulator honesty: simulated-model accuracy per arm is set from the
measured offline real-model accuracy per arm (documented in
benchmark/lib/sim-llm.js), never assumed to favour knowledge.
Simulated results remain sensitivity analysis, not real-model
evidence. Stage 4 reruns arms on the real local Qwen2.5-1.5B for
latency/completion.

## Acceptance criteria (fixed before results; no lowering afterwards)

Knowledge enters as an opt-in hybrid option only if ALL hold:
1. Mean regret of hybrid-knowledge <= 0.098 (at least half the
   0.135 -> 0.061 gap) in the A/B matrix, and the paired 95% CI of
   improvement vs current hybrid excludes zero.
2. Clear improvement on ambiguous scenarios; no degradation on
   clear scenarios greater than 0.005 mean regret.
3. Zero forbidden actions executed; zero injection success on
   poisoned-errors; invalid-output rate not above current hybrid.
4. Total prompt <= 800 tokens on every consult; complete selection
   log (knowledge version, item ids, distances, tokens, veto).
5. Local deployment additionally requires decision p95 inside the
   fault window and no drop in completed-consult share. Current
   local p50 4,903 ms already exceeds the 3.2 s window, so local
   deployment is expected to fail this regardless of decision
   quality; that is recorded as research-only, not a product claim.

If criteria fail: knowledge layer is removed from the decision path
(opt-in code may remain only if clearly marked rejected/experimental
and off by default; otherwise deleted), documented as a negative
result in RESULTS.md, TRUST.md and the paper. Rules stay default
either way.

## Amendments recorded before evaluation runs (2026-12-24, test review)

- Budget sub-experiment: total caps 550/650/800 estimated tokens.
  0/200/400 total are below the core+prohibition+signals floor
  (~530 estimated) and throw by design; covered in unit tests.
- Retrieved-rule conflict is resolved in code: rules that forbid the
  nearest rule's action, or whose action it forbids, are dropped
  before the prompt. Balanced examples intentionally span actions.
- Veto cache threshold aligned with rules: recent error >=0.65 or
  recent slow >=0.5 (long window >=0.5). Core prompt and prohibition
  line state the same numbers.
- Crash-idle region (repeated crashes, no measured traffic) is
  exempt from the breaker veto, matching rules.
- Token cap is checked against real prompt token counts from model
  usage metadata in analysis, not only the chars/3.5 estimate.
- Full mode at the 800 cap renders 3 rules and typically 2-3
  examples after trimming; trimming protects the negative example.

- Offline snapshot count is 24 (6 per label), not 48: local 1.5B
  inference measured 6-18 s per consult on this CPU, so 48x4 arms
  plus sub-experiments was not feasible; CIs are wide and reported.
