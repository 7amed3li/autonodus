# autonodus research build

Local, unpublished. Original 1.0.1 preserved separately as reference.

## Research question
When, if ever, does a constrained LLM choosing a resilience action inside
Node.js beat a well-tuned fixed-rule controller, in request success,
recovery time, cost and safety, under injected faults and poisonable
monitoring data?

## Strategies (same infrastructure, load and faults)
- `rules`: fixed thresholds (honest baseline, no API key needed)
- `llm-zero-shot`, `llm-few-shot`: Gemini, structured JSON, enum only
- `hybrid`: rules on clear signals, model only under ambiguity
- `always-normal`: lower reference
- custom `aiConsult`: validated, logged

## Safety invariants
- Model receives measured numeric diagnostics only: no raw error text,
  no error type/code/category, no crash count, no request id. Category
  derives only from structured allowlisted codes and never triggers
  mitigation; crash count alone never triggers mitigation when measured
  traffic is healthy.
- Mitigation requires corroborating measured degradation
  (`mitigationCorroborated` gate) whichever strategy chose it; crashes
  on a measurably healthy system never reach a consult and cannot trip
  the crash-loop shield.
- API key in `x-goog-api-key` header, never in the URL.
- Commands constrained to a fixed enum; local code enforces TTLs,
  probe timeouts, consultation rate limits and fingerprint dedupe.
- Every decision logged: trigger, source, input, latency, usage, outcome
  (including `rejected-uncorroborated`).

## Signals
- Memory pressure vs resolved budget (operator `memoryBudgetMB`, else
  `--max-old-space-size`, else documented weak `heap_size_limit`
  default with warning). Graduated throttle at warn, breaker above,
  monitor escalation re-fires as pressure climbs.
- Dependency error rate (long window) plus recent-slice error and
  slow rates (last ~30 samples), from explicit
  `recordDependency`/`wrapDependency` instrumentation with
  request-outcome proxy fallback (`dependencySource` reported).
- Event-loop utilization and delay p95.

## Benchmark
12 fault scenarios, fixed-action oracle and decision regret, p50/p95/p99,
recovery time, first-mitigation time, false activations, token/money
cost, injection success. Before/after for the missing-signal fixes is
generated in RESULTS.md from the archived pre-signals summary
(commit 6e757d5) under the same protocol. Paper: paper/draft.md.
