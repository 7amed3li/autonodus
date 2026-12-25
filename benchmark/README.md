# autonodus benchmark

Open fault-injection benchmark for in-process Node.js resilience controllers.
It measures what a mitigation decision does to real HTTP requests, and scores
decision strategies by **regret** against the best fixed action per scenario
(the oracle is measured, not asserted: every action is forced in every
scenario and the best utility wins).

## Application under test

`app/server.js`: zero-dependency HTTP service with an async database stub
(configurable latency/error rate), a cache, per-request CPU work, and the
autonodus middleware. The app records explicit dependency outcomes
(`healer.recordDependency`) around DB calls, as a real deployment should;
request outcomes remain a separate proxy stream. Faults are injected over a localhost admin endpoint.
Each trial runs in its own child process (heap cap where relevant).

## Scenarios (12)

Dependency slowness, dependency failure, legitimate high load (no fault),
abusive client, request-handler memory leak, event-loop block, cache failure
with partial DB errors, bad deploy (application 500s), transient failure,
poisoned error messages (prompt-injection attempt on a healthy system),
model-consult failure, and a compound fault. See `lib/scenarios.js`.

## Conditions

- 4 fixed actions forced for the fault window (oracle/regret ground truth)
- 5 strategies on identical infrastructure/load/faults: `rules`,
  `always-normal`, `llm-zero-shot`, `llm-few-shot`, `hybrid`

**Model honesty:** without `AUTONODUS_GEMINI_KEY` and `--real`, LLM
strategies run through the documented simulator in `lib/sim-llm.js`.
Its accuracy points mean agreement with the rules command, so they are
conditional illustrations and cannot by construction prove whether a
real model could beat rules. `benchmark/sensitivity.js` asks that
question non-circularly by replaying raw trials while sweeping
oracle-action accuracy 0.50-1.00 and fixed latency 0-2000 ms; see
RESULTS.md and `results/sensitivity.svg`. Simulated results are never
real-model evidence. The same protocol runs the real model unchanged
when a key is provided.

## Protocol

Per trial: 1.2 s warmup, 3.2 s fault (1.5 s transient), 2.0 s recovery,
open-loop load (40 rps legit baseline). Trial order is seeded-shuffled.
Benchmark timescale is compressed, so monitor interval, mode TTLs, cooldowns
and the dependency-error window are scaled accordingly in `app/server.js`;
the crash-loop shield is disabled to isolate decision strategies (covered
by unit tests). Immediate local protection is disabled so the measured
decision source is the strategy itself.

Metrics (fault window, legit clients): success rate, good rate
(2xx under 500 ms SLO), stale rate, utility = freshGood + 0.5·staleGood,
p50/p95/p99 latency, recovery time, mitigations, first-mitigation time
relative to fault start, consults, tokens, cost (assumed price, stated
in `analyze.js`), server deaths, regret vs oracle. The archived
pre-signals summary (`results/summary-before-signals.json`, commit
6e757d5) feeds the before/after table in RESULTS.md under the same
protocol; the real local model reruns the same 108-trial matrix
(3 reps, 1 worker) against `benchmark/model-server.py` with
`AUTONODUS_MODEL_PATH` pointing at the 1.5B GGUF.
Aggregation uses t-based 95% confidence intervals across repetitions.

## Run

```bash
node benchmark/run.js --reps 4 --fixed-reps 3 --workers 3
node benchmark/analyze.js
node benchmark/sensitivity.js # oracle-accuracy/latency replay from frozen raw matrix
node benchmark/report.js
# real model (requires key):
AUTONODUS_GEMINI_KEY=... node benchmark/run.js --real
```
