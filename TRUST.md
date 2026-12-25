# autonodus trust package

What you can verify, what the numbers prove, and where the tool must not
be trusted. Companion to RESULTS.md (generated from raw data) and
benchmark/README.md (protocol).

## Verify in one command

```bash
npm test                    # 130 unit/integration/attack tests, must be green
bash benchmark/reproduce.sh # 456-trial benchmark + analysis + report,
                            # non-destructive (benchmark/results/repro/),
                            # about 58 minutes single-worker
```

Raw data ships with the repo: `benchmark/results/raw.jsonl` (simulated
model matrix), `benchmark/results/raw-local-1.5b.jsonl` (real local
open-source model), `benchmark/results/summary.json`, plus the archived
pre-signals `summary-before-signals.json` /
`raw-local-1.5b-before-signals.jsonl` (commit 6e757d5) that feed the
before/after table. Every number in RESULTS.md is generated from these
files by `benchmark/report.js`.

## What is proven by measurement

- Fixed rules are a strong, free default: mean regret 0.050 across
  12 scenarios in the current 456-trial matrix (was 0.207 before the
  missing-signal fixes), ahead of hybrid with a simulated model
  (0.102) and the knowledge variants (0.090 to 0.104). Simulated-model
  numbers are conditional on documented assumptions; the non-circular
  oracle-accuracy sensitivity sweep in RESULTS.md is the bound that
  matters, and no swept cell beats rules across all 12 scenarios.
- Dependency slowness without errors is now visible: rules utility
  0.000 -> 0.328 in the 700 ms DB scenario via the recent slow-rate
  signal (share of last ~30 dependency samples at/above 400 ms).
- Dependency failure detection is faster: rules utility 0.311 ->
  0.422, first mitigation at 487 ms, via the recent error-rate signal
  instead of long-window dilution. Transient failure 0.100 -> 0.333,
  compound fault 0.000 -> 0.352.
- Injection through error category and crash count is closed:
  poisoned errors on a healthy system, rules utility 0.438 -> 1.000
  with zero mitigations and zero consults. Category derives only from
  structured allowlisted codes, neither category nor crash count
  triggers mitigation, model input is measured numbers only, and
  applying mitigation requires corroborating measured degradation.
- No false activation under legitimate high load: rules utility
  1.000, zero mitigations. Partial dependency failure (30% errors,
  cache down) does not fire cache-only: zero mitigations, utility
  0.689 vs oracle 0.646 (within noise, negative regret).
- Memory graduated response fires: leak scenario rules utility 0.531
  against an oracle of 0.593 (normal/throttle tie at 12 reps); see
  losses. Utility does not credit process survival.
- Mitigation bounds are enforced locally regardless of model output:
  enum-only commands, strict validation, TTL auto-revert, probe
  timeout, consultation rate limit and dedupe, corroboration gate,
  measured-numbers-only model input, API key in header, full decision
  log including `rejected-uncorroborated` outcomes.
- Hybrid routing survived model failure (utility 0.320 vs pure-LLM
  ~0.000) via rules fallback.

## What is NOT proven / known losses

- No hosted-model (Gemini) numbers: no key was available. Simulated
  numbers are conditional on documented assumptions; local-model
  numbers bound small-model quality from below and latency from above.
  A real local 1.5B model remains seconds-slow on shared CPU: in the
  rerun no consult completed inside a trial window (79 recorded, all
  busy-rejected), mean regret 0.159-0.196 vs rules 0.061 in that matrix. That is why
  the model is opt-in and off by default.
- Event-loop block: in the benchmark (250 ms/s) rules now score
  utility 1.000 with zero mitigations, matching the oracle. In the
  shadow trial on a real service, 300 ms/s blocking still drew 8
  would-be throttles and the false-positive criterion failed; see the
  shadow v2 section below. Benchmark calm is not a
  false-positive-free claim.
- Memory leak utility loss: shedding load to survive serves fewer
  fresh requests than dying after serving more (rules 0.531 vs oracle 0.593 in the current matrix).
  Utility does not credit process survival; recovery does. Root cause
  is not fixed either way.
- Detection still needs samples: recent-slice signals need ~20
  dependency samples, so low-traffic services detect slower, and
  dependency slowness detection took 1,090 ms at 40 rps because slow
  samples must first complete. Without explicit dependency
  instrumentation, request outcomes are the proxy and application
  errors can look like dependency failure.
- Throttle is per socket address, not per authenticated client;
  behind a proxy all clients share the proxy bucket. It still harms
  legitimate clients under legitimate load (forced utility 0.237 in the current matrix).
- Hybrid under legitimate load scored 0.811 in an earlier matrix (one trial
  throttled on an event-loop delay spike under parallel-trial CPU
  contention; rules scored 1.000). Variance is real; read the CIs.
- Single small benchmark application, stub dependency, compressed
  timescale, 4 strategy repetitions (12 fixed-action reps where the
  oracle was unstable). Treat CIs as part of every claim. The shadow
  trial is one fault run per arm on one local pre-client service with
  fictional data; it is not client production evidence.

## Safety limits

- Default `strategy: "rules"`. Enable a model only as `hybrid`, with
  rate limits, and after evaluating on your own traffic.
- Evaluate on your own service first with `shadowMode: true`: every
  decision path (monitor, crash, crash-loop shield, immediate local
  protection, manual `decide()`, concurrency fallback) logs the
  governed command as `outcome: "shadow"`, `applied: false`,
  `wouldApply: <command>` and applies nothing; middleware is
  pass-through (no 429/503/cacheOnly/probe) even if the control plane
  is mutated externally, and the process never exits in shadow mode.
  Proven by test/shadow-mode.test.js (8 tests). A shadow trial on a
  real local service is in benchmark/shadow/ (protocol frozen before
  results, raw data preserved).
- Shadow trial outcome (25 Dec 2026, clinic-whatsapp-assistant local
  pre-client build, fictional data, generated traffic; not client
  production): safety passed (zero applied actions, zero autonodus
  429/503, zero cacheOnly flags in 8,052 shadow requests) and
  monitoring overhead passed (healthy p95 47 ms shadow vs 48 ms none,
  CPU delta +0.3 points of one core, 3 reps each). Detection failed
  its frozen criteria: with only the request-outcome proxy, a slow or
  failing JSON store produced no cache-only decision (only ~48% of
  routes touch the store, so error/slow shares stay under thresholds;
  store-slow instead triggered event-loop throttle), legit-load
  produced a false would-be throttle under external machine load, and
  a 300 ms/s event-loop block was not detected. Memory pressure was
  detected at the warn-band crossing. In the active arm the memory
  breaker cut legit success to 0.689 vs 1.000 with no autonodus,
  because the retained allocation was released at phase end and the
  process survived unaided. Lesson: shadow first, instrument
  dependencies explicitly, and do not read a proxy-only trial as
  dependency protection.
- Shadow trial v2 (25 Dec 2026, same service, explicit host-side
  `wrapDependency` around store-touching routes, legit load moved to
  routes without app rate limits; SHADOW2_PROTOCOL.md frozen before
  results, SHADOW2_RESULTS.md generated from raw): safety PASS (zero
  applied/blocked/cacheOnly in 9,459 shadow requests, attack tests
  included), detection PASS (store-slow first cache-only 6.2 s at
  realized severity 0.924, store-fail 4.1 s, memory at the warn
  crossing, explicit source share 1.000), overhead PASS (p95 +4.1%,
  CPU +0.9 points), recovery PASS (no late starts). False-positive
  criterion FAIL: healthy/legit-load/poisoned-errors are now 0, but
  300 ms/s event-loop blocking still draws would-be throttles (x8,
  delay p95 ~310 ms is real corroboration; block observation also
  fired) and 4 would-be mitigations landed in scored recoveries
  (bar <= 1). Active arm: memory recovery success 0.996 vs v1 0.700
  after the early-probe fix (phase success 0.693 vs v1 0.689;
  descriptive, load differs), but store-slow shedding was
  breaker-dominated and cut legit success to 0.437 vs 0.755 with no
  autonodus, because cache-only is still unimplementable in that
  service. One fault run per arm; host OOM deaths under store-slow
  occurred in superseded runs and are preserved in the protocol
  amendments. Do not claim false-positive-free or store protection
  for a service without cache support.
- Instrument dependencies (`wrapDependency` / `recordDependency`).
  Explicit samples beat the request proxy; the snapshot reports
  `dependencySource` so you can verify which signal is live.
- Set `memoryBudgetMB` from your container/old-space limit, or run
  with `--max-old-space-size` (derived automatically). The
  `heap_size_limit` fallback understates pressure until near OOM
  (measured); `memoryBudgetSource` in the snapshot and a one-time
  startup warning make the weak default explicit.
- Set `dependencySlowMs` above your dependency's normal p95; the
  400 ms default assumes a sub-500 ms SLO.
- Cache-only needs handler support; otherwise it is a no-op flag.
- Continuing after `uncaughtException` is unsafe per Node.js docs;
  disable with `handleProcessErrors: false` if you prefer process exit
  and supervisor restart. Crash-loop exit is opt-in.
- Do not use as sole protection for payments, auth, or safety-critical
  paths. It sheds load; it does not guarantee correctness.

## Knowledge layer: measured and rejected (2026-12-24)

Deterministic numeric retrieval (fixed core prompt, retrieved rules and
balanced examples by weighted signal distance, hard veto outside the
model) was built inside the hybrid only and judged against acceptance
criteria fixed before results (`benchmark/KNOWLEDGE_PROTOCOL.md`).
It failed: mean regret 0.121 vs the 0.098 bar, paired improvement vs
current hybrid -0.019 (95% CI [-0.056, 0.017]), ambiguous regret
0.131 -> 0.133, clear regret degradation 0.037. Offline on 24 held-out
snapshots with the real local Qwen2.5-1.5B, full knowledge accuracy
was 0.417, identical to the current hybrid prompt, with forbidden
proposals 0.083 vs 0.375 (the veto, not the knowledge, is what makes
proposals safe; zero forbidden actions were executed). Core-only
accuracy was 0.250 and rules-only 0.333. Local consult latency p50
was 6.1-18.9 s per arm, far outside the 3.2 s fault window; in the
96-trial local matrix all 41 consults were busy-rejected and none
completed inside a trial window. The knowledge strategies remain in
the tree marked rejected/experimental, off by default, for
reproduction. Do not enable them expecting a benefit on a small
local model; a hosted model would need its own measurement against
the same frozen criteria.

## Decision recorded from the numbers

Rules are the default and now lead by a wide margin. The model is
optional and restricted to the hybrid configuration behind the
corroboration gate. If future hosted-model measurements beat rules on
ambiguous/compound faults with acceptable latency, this file and
RESULTS.md must be regenerated from new raw data before any claim
changes.

## Security fixes 2026-12-24 (attack-tested, test/security-fixes.test.js)

- General governance in `runDecision` for every strategy: hard veto
  of disproportionate mitigation (breaker on a throttle signal,
  cache without dependency corroboration) falls back to rules, and a
  model/custom NORMAL cannot cancel corroborated mitigation
  (floor). `always-normal` remains exempt as the benchmark
  lower-bound arm; forced oracle actions apply directly to the
  control plane, outside `runDecision`, by design.
- `aiConsult` combined with a named strategy throws instead of
  silently replacing it (and its veto/retrieval).
- Crash count alone never opens the breaker or exits the process,
  at any traffic level; fabricated rejections on a low-traffic
  service previously closed it for the recovery timeout.
- Repeated breaker commands do not extend OPEN recovery.
- Optional internal probe (`probeCheck`) settles HALF_OPEN without
  any user request becoming the probe; `probePath` restricts the
  first-request probe to a known health path.
- Gemini key: redirects are errors, the model name is encoded as
  one path segment, and custom endpoints need explicit
  `allowCustomEndpoint` (https, or http on localhost only).
- Knowledge/few-shot items are deep-frozen; the logged knowledge
  fingerprint is recomputed from live content.
- Model input fields are clamped to numeric ranges; event-loop
  delay is a sliding window (`eventLoopDelayWindowMs`, default
  10 s), not cumulative since process start.
- Consults have a timeout (`consultTimeoutMs`, default 30 s) and a
  concurrency cap (`maxConcurrentConsults`, default 2) with rules
  floor while the model hangs; dedupe state is pruned and capped.
- Decision-log usage is allowlisted to numeric token counts,
  entries are deep-frozen, and `all()` returns copies.
- Demo binds 127.0.0.1 only and caps SSE clients at 20; its crash
  and memory triggers are unauthenticated by design for local use.
- Remaining known risk: without explicit dependency
  instrumentation, request outcomes are the dependency proxy and
  attacker-shaped 500/slow requests can steer or mask cache-only.
  Instrument dependencies; treat the proxy as untrusted.
