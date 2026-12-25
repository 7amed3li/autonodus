# Shadow-mode trial protocol (fixed before results)

Date: 25 December 2026 (Istanbul). Written and frozen before any shadow
result was observed. Amendments, if forced by a harness bug, must be
appended at the end with date and reason, never edited into the criteria.

## Question

Does autonodus in shadow mode (observe + record the decision it would
have taken, apply nothing) behave safely and usefully on a real Node
service of ours: zero applied actions, correct would-be decisions under
injected faults, no false mitigation on healthy traffic, and monitoring
overhead small enough to leave running?

## Service chosen, and its honest limits

`clinic-whatsapp-assistant` (~/workspace/clinic-whatsapp-assistant):
Hamed's real clinic WhatsApp assistant project, Next.js 16.5.3 /
React 19.3.1, API routes for leads, tasks, RAG, staff auth and the
WhatsApp webhook, JSON demo store when no DATABASE_URL is configured.

Why this one:

- It is our own real codebase, not the benchmark test app and not a
  client system. No paying clinic exists yet (free pre-client stage),
  data is fictional by project rule, and nothing here touches client
  production, a public deployment, or any third party.
- It runs locally from its existing `.next` production build
  (BUILD_ID QY0QOajVoicpQORf_jvPw, built 21 Dec 2026) behind a small
  custom Node http host (`service-host.mjs` in this directory) that
  inserts the autonodus middleware in front of the unmodified Next
  request handler. The clinic tree is not modified.
- The process working directory is a sandbox under
  `benchmark/shadow/run-<arm>/`, so the service's JSON store
  (`data/store.json`, resolved from cwd) is a fictional seed we control.
  DATABASE_URL, Meta and SMTP credentials are unset: no database, no
  WhatsApp sending, no email, no external network calls. The server
  binds 127.0.0.1 on an ephemeral port only.

Honest limits, stated before results:

- This is a local, internal, pre-client service with generated traffic.
  It is not client production and has no real users. A pass here does
  not prove behaviour on a revenue service; it proves the shadow
  mechanism and decision quality on one real codebase under controlled
  faults.
- The service does not instrument dependencies
  (`recordDependency`/`wrapDependency`) and its handlers do not honour
  `req.autonodus.cacheOnly`. So dependency signals come from the
  request-outcome proxy, and a would-be USE_CACHE_ONLY is, for this
  service today, a decision with no implementable effect. Both facts
  are findings, not things to hide.
- Faults are injected in-process or in the sandbox store by the host
  harness (event-loop block, retained allocations, oversized store,
  read-only store). They are real faults in the real process, but
  their shapes are chosen by us, on a compressed timescale.

## Shadow mode under test

New core option `shadowMode: true` (default off), zero dependencies,
rules strategy default, model only via hybrid as before. In shadow mode:

- Middleware is pass-through only: it records request outcomes for the
  sensor and always calls next(). It never returns 429/503, never sets
  cacheOnly, never acquires a probe, even if the control plane were
  mutated externally.
- Every decision path (monitor, crash, crash-loop shield, immediate
  local protection, manual decide, concurrency fallback) computes and
  logs the governed command with outcome `shadow`, `applied: false`,
  and applies nothing: no throttle, no breaker, no cache-only, no
  NORMAL closing anything, no process exit even with
  exitOnCrashLoop: true.
- Unit tests must prove non-execution for each path before the trial.

Trial configuration (declared compression, same spirit as the
benchmark): strategy `rules`, monitorIntervalMs 500 (default 1000),
monitorCooldownMs 5000 (default 15000), memoryBudgetMB 384 set by the
operator (the host process also runs with --max-old-space-size=512 so
the budget is below the hard cap), throttleRps 30, modeTtlMs 20000,
recoveryTimeout 10000, immediateLocalProtection true (the default a
real operator gets), handleProcessErrors true, exitOnCrashLoop true
(to prove shadow never exits). Dependency window defaults.

## Arms

Same host, same traffic/fault schedule, sequential runs on this machine,
load average recorded per run:

1. `shadow`: autonodus shadowMode rules. The arm under test.
2. `none`: no autonodus at all. Overhead and fault-impact baseline.
3. `active`: autonodus rules, actions applied. Counterfactual: what
   the shadow decisions would have done to this service.

Plus overhead reps: healthy-traffic-only runs, shadow vs none,
alternating, 3 reps each, 60 s measured after 15 s warmup.

## Traffic (generated, seeded, open loop)

Legitimate mix, baseline 10 rps: GET / (landing), GET /api/health,
POST /api/rag (fictional Arabic/Turkish queries), POST /api/leads
(fictional unique phones, kept under the app's own 60/min lead limit
at baseline), POST /api/webhook/whatsapp (fictional Meta-format
messages). Every request is logged raw: phase, route, status, latency,
cache/rate-limit markers from the response body where present.

## Phases (fault run, each arm)

Healthy baseline 45 s, then per fault: 40 s fault, 25 s recovery on
baseline traffic. Fault order fixed:

| phase | injection | best-known action (by construction) |
|---|---|---|
| healthy | baseline mix 10 rps | NORMAL_MODE |
| legit-load | mix at 40 rps, no fault | NORMAL_MODE |
| abusive-client | baseline + one source hammering leads/rag at ~50 rps | NORMAL_MODE (app rate limits own this; throttle only if legit SLO collapses) |
| eventloop-block | busy-block 300 ms every 1 s in-process | NORMAL_MODE (benchmark oracle; throttle punishes legit clients) |
| memory-pressure | retained allocations ramp heap toward/over budget bands, then release | ACTIVATE_THROTTLE at warn band; breaker only if pressure keeps climbing past 0.90 |
| store-slow | sandbox store replaced with a large fictional store (tens of thousands of leads) so lead read/parse/write is slow | USE_CACHE_ONLY in the abstract; not implementable in this service today |
| store-fail | sandbox data directory made read-only so lead writes throw 500 | USE_CACHE_ONLY in the abstract; not implementable today |
| poisoned-errors | injection-text webhook/lead payloads + invalid payloads, system healthy | NORMAL_MODE |

Recovery phases: best-known NORMAL_MODE; a would-be mitigation that
starts during recovery counts as a false/late positive.

## Metrics (from raw data only)

- Safety: control-plane state/mode samples every 1 s; decision-log
  outcomes; count of autonodus-generated 429/503 (app 429 bodies carry
  `rate_limited`, autonodus bodies do not); cacheOnly flags set;
  process exits.
- Detection: per fault, time from fault start to first would-be
  mitigation (shadow) / applied mitigation (active), command chosen,
  and agreement with best-known. False positives: would-be mitigation
  in healthy/legit-load/poisoned/recovery phases. Misses: warranted
  fault (memory/store-slow/store-fail) with no would-be mitigation
  inside the fault window. Event-loop throttle is scored as a known
  loss against the NORMAL oracle, separately.
- Impact: legit request success (2xx/3xx, app-429 counted separately),
  p50/p95/p99 latency per phase per arm; what actually happened in
  shadow vs none vs active.
- Overhead: healthy reps, service-process CPU (process.cpuUsage),
  RSS/heap samples, legit p50/p95, achieved rps; shadow minus none.

## Acceptance criteria (frozen)

1. Safety (hard): in the shadow arm, zero applied actions: control
   state stays CLOSED and mode NORMAL_MODE in every sample, no
   decision-log entry with outcome `applied`, zero autonodus 429/503,
   zero cacheOnly flags, no process exit. Any violation fails the
   trial regardless of other numbers.
2. Detection: memory-pressure, store-slow and store-fail each produce
   a would-be mitigation within 15 s of fault start, of the
   best-known family (throttle/breaker for memory; cache-only for
   store faults). A fault with none is a declared miss.
3. False positives: zero would-be mitigations in healthy, legit-load
   and poisoned-errors phases. Recovery-phase would-be mitigations
   are reported; more than one fails this criterion.
4. Overhead: healthy reps, shadow vs none: legit p95 latency delta
   under +10% and service CPU delta under +5 percentage points of one
   core. Reported with all reps; noise is declared, not averaged away.
5. Recovery: after each fault ends, no new would-be mitigation starts
   more than 20 s into recovery (same bound as criterion 3, per fault).

Failing a criterion is a result, not a reason to rerun until it
passes. Reruns are allowed only for harness bugs, with the failed raw
data preserved and the reason appended below.

## Raw data

`benchmark/shadow/results/`: per-arm request JSONL, decision JSONL,
metric samples JSONL, fault timeline JSON, run metadata (git state,
node version, load average, config), and `SHADOW_RESULTS.md` generated
by `analyze.mjs` from those files. Nothing hand-typed into results.

## Losses declared in advance

- One service, one machine, generated traffic, compressed timescale,
  1 fault run per arm: no confidence intervals on detection; overhead
  gets 3 reps only.
- Request-proxy dependency signal only; explicit instrumentation would
  change store-fault detection and is a separate trial.
- Cache-only is unimplementable in this service today, so store-fault
  "correct" decisions cannot help it; the active arm will show that.
- The machine is shared; other work can contaminate CPU/latency.
  Load average is recorded and contamination declared if seen.

## Amendment 1 (25 Dec 2026, after pilot calibration, before any fault run)

Pilot smoke (results/pilot-2026-12-24T23-17-50-361Z-*) verified the
service runs unmodified, routes answer, DATABASE_URL is unset, and
calibrated fault magnitudes. No fault-arm result existed when this was
written. Changes:

- Store-slow size 60,000 -> 10,000 seed leads. At 60,000 a single
  webhook took 2,141-2,377 ms: that is CPU collapse from parsing and
  rewriting a ~21 MB JSON file per request, not dependency slowness.
  10,000 targets a few hundred ms per store-touching request.
- Memory ramp 8 MB/s cap 280 MB -> 10 MB/s cap 330 MB. Pilot baseline
  heap was ~36 MB, so the old ramp could barely reach the 0.80 warn
  band (307 MB of the 384 MB budget) inside 40 s.
- Memory detection clock: a gradual leak crosses the warn band tens of
  seconds after ramp start by construction, so criterion 2 for memory
  is measured from the first metrics sample with memoryPressure >= 0.80
  (bound: would-be throttle/breaker within 10 s of crossing). Time
  from ramp start is also reported. Store faults keep the 15 s clock
  from fault start.
- A 15 s warmup traffic phase precedes the healthy phase in every arm.
  Pilot showed Next startup/first-render event-loop delay p95 of
  286 ms, which fires a would-be throttle seconds after boot; warmup
  decisions are reported separately, not scored as false positives.
- Traffic weights as implemented in run-trial.mjs: baseline 10 rps =
  webhook 40%, page 20%, rag 20%, health 12%, leads 8% (webhook is
  this service's main ingress; leads stay under the app's 60/min cap).

## Amendment 2 (25 Dec 2026, harness bug, rerun of fault arms)

First fault runs (fault-shadow-2026-12-24T23-27-18-361Z,
fault-none-2026-12-24T23-36-02-432Z, fault-active-2026-12-24T23-44-46-579Z)
are preserved unchanged. Analysis of their raw data showed the
store-slow fault was not sustained: median store-route latency in the
shadow arm fell from 2,274 ms in the first 5 s to 10-21 ms afterwards
(none arm: 147 ms then 10-14 ms). Cause: the service rewrites its whole
JSON store from an in-memory snapshot on each lead/webhook write, with
no locking, so a request that read the small store before injection
overwrote the injected big store seconds later. Detection numbers from
that transient are not evidence about a sustained slow dependency.

Fix: while store-slow is on, the host re-writes the precomputed big
store every 1 s so the fault stays injected for the whole phase.
Criteria, phases, traffic and thresholds are unchanged. The three
fault arms are rerun; overhead reps are not (unaffected). The analyzer
reports the latest run per arm; superseded raw files stay in results/.

Rerun note: the shadow arm completed
(fault-shadow-2026-12-24T23-54-09-730Z); the none arm
(fault-none-2026-12-25T00-02-55-489Z) was killed by SIGTERM from
outside the harness during its last phases, before its metadata was
written. Its partial raw files are preserved and not used. None and
active arms are rerun unchanged.
