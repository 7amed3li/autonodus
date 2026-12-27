# Changelog

## 2.0.1 (2026-12-27)

Documentation and discoverability only; no runtime code changes.
README restructured: install line and shadow-mode quick start first,
badges, table of contents, when-to-use guidance, an honest comparison
with opossum, cockatiel, and @fastify/under-pressure (including what
autonodus deliberately does not implement: retry, backoff, bulkhead,
per-call timeout, fallback), and an options/thresholds reference.
Measurements and losses unchanged, including the failed false-positive
criterion from the shadow trial. package.json: keyword-front
description, added keywords (express, load-shedding, fault-tolerance,
rate-limiting, circuit breaker, and related terms for implemented
behavior only), `sideEffects: false`.

## 2.0.0 (2026-12-26)

Measured rewrite of 1.0.1. Summary of everything below: proactive
monitoring instead of crash-only triggering, TTL-bounded modes, fixed
rules as the measured default (mean regret 0.050 across 12 fault
scenarios in a 456-trial fault-injection benchmark) with the model
opt-in behind a corroboration gate, shadow mode proven non-executing
under attack tests and trialled on a local pre-client service (safety,
detection, overhead, and recovery criteria passed; the false-positive
criterion failed and is declared in TRUST.md), knowledge and prediction
layers built, measured, and rejected, 130 tests, zero dependencies,
MIT license file, honest README, and a non-destructive one-command
benchmark reproduction (`bash benchmark/reproduce.sh`). This is
mitigation and graceful degradation, not self-healing.

## Unreleased (local research build, unpublished)

### Shadow security + detection fixes (2026-12-25, attack-tested)
- Mutation escape closed: strategies/consults receive a frozen
  config and frozen snapshot copy; governance runs on the original
  snapshot; `shadowMode` is captured at construction. A custom
  strategy flipping `config.shadowMode` or faking signal values
  cannot apply anything in shadow or fake corroboration in active.
- Throwing callbacks (`onCrashCaptured`, `onAiConsulted`,
  `onDecision`) cannot crash the host, loop rejections, or cancel a
  governed decision; a throwing strategy falls back to the rules
  floor. Malicious error objects (throwing getters) are safe.
- Decision-log flooding bounded: repetitive skipped entries
  coalesce with suppressed counts, crash handling coalesces beyond
  20 processed crashes/s (shield counting continues), oversized
  knowledge/shadow/input fields are bounded before clone.
- Rules/always-normal decisions no longer consume the model consult
  budget, so shadow would-be logs no longer go missing after
  `maxConsultsPerMinute` decisions. Shadow + model strategy still
  pays per consult and sends sanitized numbers to the provider;
  rules shadow sends nothing.
- `sensor.snapshot({ peek: true })` for external polling without
  resetting ELU/delay windows.
- ELU alone no longer throttles (monitor, rules, veto): it needs
  delay p95 >= 100 ms corroboration; delay >= 250 ms still fires
  alone. External CPU load produced ELU 1.0 / delay 75.6 ms and a
  false would-be throttle on healthy legit traffic.
- Combined degraded rate (`dependencyRecentDegradedRate`, failed-or-
  slow recent share) fires cache-only at >= 0.5 with a slow
  component (recent slow >= 0.25); pure errors keep the 0.65 bar
  after a guard benchmark showed degraded-alone firing on binomial
  noise at 30% partial failure (hybrid cache-fail -0.168, fixed and
  rerun: -0.032; rules worst delta -0.002 across the guard subset).
- Event-loop block visibility: timer-drift probe counts repeated
  blocks (>= 150 ms drift, 5 s window); monitor observation signal
  `monitor:eventLoopBlock` is rules-decided, logged, never applied
  as NORMAL, and spends no model consult. Mitigation still needs
  ELU+delay corroboration (benchmark oracle for blocking is NORMAL).
- Memory early probe: when pressure cools below the low band, an
  OPEN circuit half-opens immediately for a probe instead of
  waiting out `recoveryTimeout`; shadow logs the would-be release.
- 21 attack/mechanism tests in test/shadow-security.test.js;
  full suite 130/130.
- Trial v2 (explicit dependency instrumentation, legit load on
  un-rate-limited routes, protocol frozen before results in
  benchmark/shadow/SHADOW2_PROTOCOL.md, results generated from raw):
  safety PASS (zero applied/blocked/cacheOnly in 9,459 shadow
  requests), detection PASS (store-slow cache-only 6.2 s at severity
  0.924, store-fail 4.1 s, memory at the warn crossing), overhead
  PASS (p95 +4.1%, CPU +0.9 points), recovery PASS. False-positive
  criterion FAIL: event-loop blocking still draws would-be throttles
  (x8; block observation fired) and 4 would-be mitigations landed in
  scored recoveries (bar <= 1), though healthy/legit-load/poisoned
  are now 0. Active memory recovery success 0.996 vs v1 0.700 with
  the early probe (phase 0.693 vs v1 0.689, descriptive). Store-slow
  decisions were breaker-dominated (14 breaker / 2 cache-only) and
  active shedding cut legit success to 0.437 vs 0.755 with no
  autonodus: cache-only remains unimplementable in that service.

### Shadow mode (2026-12-25)
- `shadowMode: true` observes and logs would-be decisions
  (`outcome: "shadow"`, `applied: false`, `wouldApply`) and applies
  nothing on any path: monitor, crash, crash-loop shield (never
  exits, even with `exitOnCrashLoop`), immediate local protection,
  manual `decide()`, concurrency fallback, internal probe.
  Middleware is pass-through and enforces nothing even if the control
  plane is mutated externally. `healer.shadowMode` /
  `healer.shadowDecisions()` expose it; 8 tests in
  test/shadow-mode.test.js prove non-execution. Trial on a real local
  service: benchmark/shadow/ (protocol frozen before results).

## 2.0.0-alpha.1 (local research build, unpublished)

### Security hardening (2026-12-24, attack tests before/after)
- General veto + NORMAL floor in runDecision for all strategies;
  aiConsult with a named strategy throws; crash count alone never
  breakers or exits; breaker re-apply does not extend recovery;
  internal probeCheck/probePath; Gemini redirect/endpoint/model
  hardening; deep-frozen knowledge; clamped model input; sliding
  event-loop delay window; consult timeout/concurrency caps;
  decision-log usage allowlist and immutable entries; per-address
  throttle buckets; demo localhost-only with SSE cap.
  12 attack tests in test/security-fixes.test.js (10 failing and
  1 hanging before, 12/12 after).

### Missing-signal fixes (measured before/after in RESULTS.md)
- Dependency latency signal: recent-slice slow rate (share of last ~30
  dependency samples at/above `dependencySlowMs`, default 400 ms) plus
  recent error rate, from explicit `recordDependency`/`wrapDependency`
  instrumentation with request-outcome proxy fallback. Dependency
  slowness without errors was previously invisible (regret 0.497).
- Faster dependency-failure detection: recent-slice error rate
  (threshold 0.65 over last ~30 samples) instead of waiting for warmup
  successes to dilute out of the long window; partial-failure noise
  (30% errors) stays below the bar.
- Injection channels closed: error category derives only from
  structured allowlisted codes (never message text) and neither
  category nor crash count triggers mitigation; model input is
  measured numbers only (no type/code/category/crash count);
  mitigation requires corroborating measured degradation
  (`mitigationCorroborated` gate, `rejected-uncorroborated` log
  outcome); crashes on measurably healthy traffic never consult and
  cannot trip the crash-loop shield.
- Memory budget completed: operator `memoryBudgetMB`, else derived
  from `--max-old-space-size`, else the documented weak
  `heap_size_limit` default with a one-time warning; snapshot exposes
  budget, source and `heapUsedVsLimit`. Graduated response: throttle
  at warn (0.8), breaker at 0.85, monitor escalation re-fires as
  pressure climbs; monitor cooldown is per signal and dependency is
  checked before event-loop.
- Tests: 35 unit/integration tests.

## 2.0.0-alpha.0 (local research build, unpublished)

### Fixed vs 1.0.1
- Proactive monitor (heap vs memory budget, event-loop delay/utilization,
  dependency error rate) with hysteresis + cooldown; no longer crash-only.
- THROTTLE / CACHE_ONLY expire via TTL and auto-revert.
- NORMAL_MODE closes an open circuit.
- Probe lock has a timeout; probe health is 200-399 (404 is not healthy).
- Memory pressure = heapUsed / operator memoryBudgetMB (default
  heap_size_limit, documented weak: stays <0.45 until OOM on Node 24).
- Model input sanitized: categories/codes/numbers only, no raw error text.
- API key in header, not URL. Structured JSON output with schema.
- Consultation rate limit + error-fingerprint dedupe.
- Per-instance state; dispose() removes process listeners and timers.
- Crash-loop shield opens the circuit; process exit is opt-in
  (`exitOnCrashLoop`), default off.
- Retry-After reflects remaining recovery time.
- Decision log (trigger, source, input, latency, usage, outcome).
- Comparable strategies: rules / llm-zero-shot / llm-few-shot / hybrid /
  always-normal, all behind one signature.
- TypeScript definitions; 25 unit/integration tests (`npm test`).
- README claims corrected (no V8 C++ internals, cache-only needs handler
  support, no Fastify adapter yet, mitigation not root-cause repair).

### Breaking
- Default strategy is `rules` (measured: model strategies did not beat
  rules; see RESULTS.md/TRUST.md). Model is opt-in via `hybrid`.
- Crash-loop no longer exits the process by default.
- Snapshot shape changed: `errorMessage` removed, category/code/fingerprint
  and dependency/event-loop-delay fields added.

### Benchmark and trust package
- Open fault-injection benchmark: 12 scenarios, 384 trials, fixed-action
  oracle and decision regret, raw data in benchmark/results/.
- Real local open-source model evaluation (Qwen2.5-1.5B-Instruct Q4_K_M):
  breaker-biased, seconds of latency on shared CPU; model made opt-in.
- RESULTS.md generated from raw data; TRUST.md states proven claims,
  losses, and safety limits. One-command reproduction:
  bash benchmark/reproduce.sh
