# autonodus

[![npm version](https://img.shields.io/npm/v/autonodus.svg)](https://www.npmjs.com/package/autonodus)
[![npm downloads](https://img.shields.io/npm/dm/autonodus.svg)](https://www.npmjs.com/package/autonodus)
[![license](https://img.shields.io/npm/l/autonodus.svg)](LICENSE)
[![node](https://img.shields.io/node/v/autonodus.svg)](https://www.npmjs.com/package/autonodus)
[![types](https://img.shields.io/npm/types/autonodus.svg)](index.d.ts)

Zero-dependency resilience middleware for Node.js (>= 18). It monitors
runtime signals (heap pressure against an operator memory budget, event-loop
delay and utilization, dependency error and slowness rates), chooses one
constrained mitigation command, and applies it at runtime: circuit breaker,
per-address throttle, or a cache-only flag your handlers honor. Every mode
has a TTL and auto-reverts, and every decision is logged with its trigger,
source, and sanitized numeric input.

**This is mitigation and graceful degradation, not self-healing and not
root-cause repair.** It does not fix memory leaks, bad deploys, or failing
dependencies. It sheds or redirects load while they last, and shedding load
can itself harm legitimate traffic. Read the losses below before enabling
anything beyond shadow mode.

## Install

```bash
npm install autonodus
```

Try the chaos demo without installing anything into your project:

```bash
npx autonodus-demo
```

## Quick start: shadow mode first

Start in shadow mode, with the default rules strategy, and read the
would-be decisions before trusting it with actions. Shadow mode observes,
computes, and logs the decision it would have taken, and applies nothing.

```js
import { createHealer } from 'autonodus';

const healer = createHealer({
  shadowMode: true,
  memoryBudgetMB: 512, // heap budget from your container/old-space limit
});
app.use(healer.tracerMiddleware);
app.use(healer.healerMiddleware);

// Instrument dependencies explicitly. This is the trustworthy signal for
// dependency failure and slowness detection.
const query = healer.wrapDependency((sql) => db.query(sql));
// or record manually: healer.recordDependency({ ok, latencyMs });

// Later: what would it have done?
console.log(healer.shadowDecisions());
```

Shadow with rules sends nothing anywhere and costs only monitoring. Shadow
with a model strategy still consults the model to compute would-be
decisions: it pays per consult (rate-limited, deduped) and sends sanitized
numeric snapshots to the provider. Evaluate rules in shadow first.

When the shadow log looks sane on your traffic, drop `shadowMode`. The
default strategy is `rules` and needs no API key. Cache-only is a flag
(`req.autonodus.cacheOnly`); your handlers must implement serving from
cache. Without handler support it does nothing, and breaker-dominated
shedding can make a slow dependency worse, as measured below.

The middleware signature is Express-style `(req, res, next)` on raw Node
request/response objects, so it also works with native `node:http`.
Examples for Express, Fastify (via `request.raw`/`reply.raw` in an
`onRequest` hook), and NestJS (Express platform) are in `examples/`. The
Express wiring was smoke-tested against a real Express 5.3.0 install; the
Fastify and NestJS examples were not run against real installs and are
wiring patterns to verify, as `examples/README.md` states. The core
package has zero dependencies either way, and there is no dedicated
Fastify plugin.

Model strategies are opt-in and need a key or a custom consult function:

```js
createHealer({ strategy: 'hybrid', geminiApiKey: process.env.GEMINI_KEY });
```

## Contents

- [When to use this, and when not](#when-to-use-this-and-when-not)
- [How it compares](#how-it-compares)
- [Options reference](#options-reference)
- [What the measurements say](#what-the-measurements-say)
- [Safety limits](#safety-limits-when-not-to-use-this)
- [Reproduce the numbers](#reproduce-the-numbers)
- [License](#license)

## When to use this, and when not

Use it when you run a small Node.js service with no SRE team and want a
measured, reversible way to shed load under memory pressure, event-loop
saturation, or a failing or slowing dependency, starting in shadow mode so
you see the would-be decisions on your own traffic first.

Do not use it as your only protection, and not as sole protection for
payments, auth, or safety-critical paths. It sheds load; it does not
guarantee correctness, and it does not repair root causes. Nobody is known
to run it in production yet. If you trial it in shadow mode, a report of
the would-be decisions and false positives is the most useful thing you
can send back (see [Safety limits](#safety-limits-when-not-to-use-this)).

## How it compares

Honest positioning, because every evaluator asks. The mature libraries
below are widely adopted and battle-tested; autonodus is new, and its
claim is narrower: runtime signals choose among three load-shedding
actions, shadow mode first, with a published fault-injection benchmark
that includes its own losses.

| | autonodus | opossum | cockatiel | @fastify/under-pressure |
|---|---|---|---|---|
| Main job | Load shedding chosen from runtime signals: circuit breaker, throttle, cache-only flag | Circuit breaker around function calls | Resilience policies you compose per call site (retry, circuit breaker, bulkhead, timeout, fallback) | Load shedding for Fastify based on event-loop delay, heap, and RSS thresholds |
| Who decides | Fixed rules by default; optional constrained model under ambiguity, behind a corroboration gate | Your error/timeout thresholds per breaker | Your policy configuration per call site | Your thresholds; sheds with 503 past them |
| Shadow mode | Yes: logs would-be decisions, applies nothing, attack-tested | No | No | No |
| Dependencies | Zero | Zero | Zero | Fastify plugin |
| Node versions | >= 18 | Current release: ^22, ^24, or ^26 | Current release: >= 22 | Fastify ecosystem |
| Maturity | New (2.0.0, Dec 2026), no known production users | Mature, widely adopted since 2016 | Mature, widely adopted since 2019 | Mature within Fastify |

What autonodus deliberately does not implement: retry, backoff, bulkhead,
per-call timeout, and fallback policies. If you need those, cockatiel is
the right tool. If you need a proven circuit breaker around individual
calls, opossum is the right tool. If you are on Fastify and only need
threshold shedding, under-pressure is simpler. Autonodus is for the case
where you want the process itself watched (memory budget, event loop,
dependency health) and one constrained, TTL-bounded, logged mitigation
chosen for you, evaluated in shadow mode before it ever acts.

## Options reference

`createHealer(options)` returns a healer with `tracerMiddleware`,
`healerMiddleware`, `wrapDependency(fn)`, `recordDependency({ ok,
latencyMs })`, `shadowDecisions()`, `decisionLog`, `controlPlane`,
`sensor`, `monitor`, and `dispose()`. Full types ship in `index.d.ts`.

Common options:

| Option | Default | Meaning |
|---|---|---|
| `shadowMode` | `false` | Observe only: log would-be decisions, apply nothing on any path. Start here. |
| `strategy` | `'rules'` | Decision strategy. `'rules'` is the measured default and needs no key. `'hybrid'` lets a model decide only under ambiguity, with rules fallback and a corroboration gate. Other names exist for research reproduction. |
| `memoryBudgetMB` | derived | Heap budget pressure is measured against. Set it from your container or old-space limit; derived from `--max-old-space-size` when present. |
| `dependencySlowMs` | `400` | Latency at or above which a dependency sample counts as slow. Set above your dependency's normal p95. |
| `throttleRps` | `10` | Per-address request rate while throttle mode is active. Buckets are per socket address, never `X-Forwarded-For`. |
| `modeTtlMs` | `60000` | How long an applied mitigation mode lasts before it auto-reverts. |
| `recoveryTimeout` | `30000` | Circuit breaker open duration before a probe is allowed. |
| `probeTimeoutMs` | `10000` | Timeout for the half-open probe. |
| `monitorIntervalMs` | `1000` | Background monitor tick. |
| `handleProcessErrors` | `true` | Capture `uncaughtException` / `unhandledRejection` as signals. Continuing after `uncaughtException` is unsafe per Node.js docs; disable if you prefer crash-and-restart. |
| `exitOnCrashLoop` | `false` | Opt-in process exit when crashes loop past the threshold. |
| `geminiApiKey` | none | Only for model strategies. Rules never need a key and send nothing anywhere. |
| `maxConsultsPerMinute` | `6` | Rate limit on model consults. |
| `onDecision` | none | Callback per decision-log entry. Throwing callbacks cannot crash the host. |
| `thresholds` | see below | Overrides for the rules thresholds. |

Default thresholds (`DEFAULT_THRESHOLDS`, exported):

| Threshold | Default | Fires |
|---|---|---|
| `memoryWarn` | `0.80` | Throttle at 80% of the memory budget |
| `memoryBreaker` | `0.85` | Circuit breaker at 85% of the memory budget |
| `eventLoopThrottle` | `0.90` | Event-loop utilization bar; needs delay corroboration (below) |
| `eventLoopDelayThrottleMs` | `250` | Event-loop delay p95 that throttles on its own |
| `eventLoopDelayCorroborationMs` | `100` | Delay p95 that corroborates a utilization signal |
| `dependencyErrorCache` | `0.50` | Long-window dependency error rate for cache-only |
| `dependencyRecentErrorCache` | `0.65` | Recent-slice error rate for cache-only |
| `dependencySlowRateCache` | `0.50` | Recent slow-sample share for cache-only |
| `dependencyDegradedRateCache` | `0.50` | Recent failed-or-slow share for cache-only |

## What the measurements say

Version 2.0.0 is a measured rewrite of the published 1.0.1 (see
CHANGELOG.md). The 1.0.1 README claimed things its code did not do. This
README claims only what the benchmark, the shadow trial, and the test suite
in this repository measured, and states the losses next to the wins.

Full numbers, confidence intervals, raw data, and protocol:
[RESULTS.md](RESULTS.md), [TRUST.md](TRUST.md), `benchmark/`,
`benchmark/shadow/`.

### Rules beat the model, so rules are the default

The benchmark is an open fault-injection harness: a real HTTP application,
12 fault scenarios, every mitigation action forced in every scenario to
measure the best fixed action (the oracle), and each strategy scored by
regret (oracle utility minus strategy utility). Utility counts fresh good
requests plus half-weight stale cache successes during the fault window.

In the current 456-trial matrix, mean regret across the 12 scenarios:

| strategy | mean regret |
|---|---|
| rules (default, free, instant) | 0.050 |
| hybrid-core (simulated model) | 0.090 |
| hybrid-knowledge-rules (simulated model) | 0.095 |
| hybrid (simulated model) | 0.102 |
| hybrid-knowledge (simulated model) | 0.104 |

Simulated-model numbers are conditional on documented simulator
assumptions and are never presented as real-model evidence. A non-circular
sensitivity sweep (accuracy defined as probability of choosing the
empirical oracle action) found no accuracy/latency cell that beats rules
across all 12 scenarios when injected model failure is retained, even at
oracle-action accuracy 1.00 and zero added latency. Excluding the
model-failure scenario, break-even needs near-oracle accuracy within
roughly 175 ms. A real local open-source model (Qwen2.5-1.5B-Instruct
Q4_K_M on shared CPU) was worse: no consult completed inside a trial window
in the rerun, and mean regret was 0.159 to 0.196 depending on strategy,
against rules at 0.061 in that matrix. No hosted-model numbers exist; no
key was available. That is why the model is opt-in, restricted to the
`hybrid` configuration (rules on clear signals, model only under ambiguity,
rules fallback, corroboration gate), and off by default.

Two later layers were built, measured against acceptance criteria frozen
before results, and rejected: a deterministic knowledge-retrieval layer
(mean regret 0.104 against a 0.098 bar) and a shadow prediction layer
(regret 0.480 against 0.286 for a plain EWMA baseline, with more false
alarms). Their code stays in the tree marked rejected/experimental, off by
default, for reproduction. Do not enable them expecting a benefit.

### Sensing was the binding constraint

Before/after under the same protocol, rules utility per scenario:

- Dependency slowness (700 ms, no errors) was invisible: 0.000 to 0.328
  after adding a recent slow-rate signal from explicit dependency
  instrumentation. First mitigation at 1,090 ms, because slow samples must
  first complete.
- Dependency failure: 0.311 to 0.422, first mitigation at 487 ms, via a
  recent-slice error rate instead of a diluting long window.
- Poisoned error messages on a healthy system: 0.438 to 1.000 with zero
  mitigations. Error category and crash count no longer trigger mitigation,
  model input is measured numbers only, and applying mitigation requires
  corroborating measured degradation.
- Compound fault: 0.000 to 0.352. Transient failure: 0.100 to 0.333.
- Legitimate high load: utility 1.000, zero false activations in the
  benchmark matrix.

### Mitigation is often harmful

The best measured action was NORMAL_MODE (do nothing) in 6 of 12 scenarios.
A forced circuit breaker under legitimate load scored utility 0.361 in the
current matrix, forced throttle 0.237, forced cache-only 0.500. Any
controller that mitigates eagerly pays for it in good requests. Memory
shedding is a trade, not a win: in the leak scenario rules scored 0.531
against an oracle of 0.593, because shedding load to survive serves fewer
fresh requests than dying after serving more. Utility does not credit
process survival; read recovery alongside it.

### Shadow mode on a real local service

`shadowMode: true` observes, computes, and logs the decision it would have
taken, and applies nothing on any path: no throttle, breaker, cache-only
flag, probe, or process exit, and the middleware is pass-through even if
the control plane is mutated externally. This was attack-tested (a custom
strategy flipping `config.shadowMode` or faking snapshot values cannot
apply anything or fake corroboration).

It was then trialled on a real local service (clinic-whatsapp-assistant, a
pre-client local build with fictional data and generated traffic on
127.0.0.1; not client production, no real users). Protocol and acceptance
criteria were frozen before results; raw data is preserved in
`benchmark/shadow/results/`.

Trial v2, with explicit host-side dependency instrumentation around the
store-touching routes, one fault run per arm:

- Safety PASS: zero applied actions, zero autonodus 429/503, zero
  cacheOnly flags across 9,459 shadow requests.
- Detection PASS: store-slow first cache-only decision at 6.2 s (realized
  severity 0.924), store-fail at 4.1 s, memory pressure at the 0.80
  warn-band crossing, explicit dependency source share 1.000.
- Legitimate load: zero false mitigations, legit success 1.000.
- Overhead PASS: healthy p95 +4.1% and CPU +0.9 points of one core against
  the no-autonodus arm, 3 reps each.
- Recovery PASS: no late mitigation starts.

Losses from the same trial, stated plainly:

- **False-positive criterion FAIL.** Healthy, legit-load, and
  poisoned-errors phases are now clean, but 300 ms/s event-loop blocking
  still drew 8 would-be throttles, and 4 would-be mitigations landed in
  scored recovery phases against a bar of at most 1. This tool is not
  false-positive-free.
- **Store-slow decisions were breaker-dominated** (14 breaker, 2 cache-only
  in the shadow arm). In the active arm that shedding cut legit success to
  0.437 against 0.755 with no autonodus at all, because cache-only is not
  implementable in that service (handlers ignore the flag). Do not read
  this as store protection for a service without cache support.
- One fault run per arm on a shared machine: no confidence intervals on
  detection. In trial v1, without explicit dependency instrumentation, the
  request-outcome proxy missed store slowness and failure entirely (only
  about 48% of routes touched the store). That loss stands for
  uninstrumented services: instrument dependencies, or do not claim
  dependency protection.

## Safety limits: when not to use this

- Not your only protection. Detection needs samples: recent-slice signals
  need roughly 20 dependency samples, so low-traffic services detect
  slower. Without explicit instrumentation, request outcomes are the proxy
  and application errors can look like dependency failure, and
  attacker-shaped slow or failing requests can steer or mask cache-only.
- Throttle buckets are per socket address, never `X-Forwarded-For`. Behind
  a proxy, all clients share the proxy bucket.
- Set `memoryBudgetMB` from your real limit, or run with
  `--max-old-space-size` and it is derived from that. The fallback
  denominator (`heap_size_limit`) understates pressure until near OOM; the
  snapshot exposes `memoryBudgetSource` and startup warns once when the
  weak default is in use.
- Set `dependencySlowMs` above your dependency's normal p95. The 400 ms
  default assumes a sub-500 ms SLO.
- Continuing after `uncaughtException` is unsafe per Node.js docs. It is
  kept for compatibility, can be disabled (`handleProcessErrors: false`),
  and process exit on crash loop is opt-in (`exitOnCrashLoop`).
- Do not use as sole protection for payments, auth, or safety-critical
  paths. It sheds load; it does not guarantee correctness.
- npm download counts for 1.0.1 (602 requests, most of them automated:
  mirrors, indexes, security scans) are not adoption and are not evidence
  that anyone runs this in production. Nobody is known to.

## Reproduce the numbers

From a repository checkout (the benchmark is not in the npm tarball):

```bash
npm test                      # 130 unit/integration/attack tests
bash benchmark/reproduce.sh   # 456-trial benchmark, analysis, report
```

`reproduce.sh` is non-destructive: it writes to `benchmark/results/repro/`
and never overwrites the archived raw data or RESULTS.md. The full matrix
is single-worker and took about 58 minutes on the author's machine;
`REPRO_QUICK=1 bash benchmark/reproduce.sh` runs a 1-rep smoke version
whose numbers are not comparable. Raw trial data ships in
`benchmark/results/` and `benchmark/shadow/results/`. Protocol and
simulator assumptions: `benchmark/README.md`,
`benchmark/shadow/SHADOW2_PROTOCOL.md`.

## License

MIT. See [LICENSE](LICENSE).
