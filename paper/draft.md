# When Does a Constrained LLM Beat Fixed Rules Inside Node.js?
## An Empirical Study of In-Process Resilience Decisions under Injected Faults

*Draft. LLM-strategy numbers marked (sim) come from a documented simulator;
numbers marked (local) come from a real open-source model,
Qwen2.5-1.5B-Instruct GGUF Q4_K_M (Apache-2.0) served locally on CPU via
llama-cpp-python 0.3.38. No hosted-model key was available.*

## Abstract

In-process resilience controllers (circuit breakers, throttles, cache-only
degradation) act in milliseconds, but choosing *which* mitigation to apply
is usually left to fixed thresholds. We study whether a language model,
constrained to choosing one command from a fixed enum and fed only
sanitized numeric diagnostics, beats a well-tuned fixed-rule controller
inside a Node.js service. We built an open fault-injection benchmark
(12 scenarios, 456 trials in the current matrix, real HTTP load,
per-trial process isolation)
and score every strategy by regret against the best fixed action measured
in the same scenario. Sensing, not decision quality, was the binding
constraint: dependency slowness without errors was invisible to every
strategy (utility 0.000), dependency-failure detection waited ~1.2 s for
an error-rate window to cross threshold (rules utility 0.311 vs oracle
0.495), and poisoned error messages triggered mitigation on a healthy
system through error-category and crash-count channels (rules utility
0.438 vs oracle 1.000) despite raw-text sanitization. We then fixed the
sensing layer (recent-slice dependency error/slow-rate signals from
explicit instrumentation, category/crash channels closed, corroboration
gate on applying mitigation, memory-budget derivation with graduated
response) and reran the identical protocol. Rules mean regret fell
0.207 -> 0.050 in the current matrix (hybrid 0.102). The original
simulator points define accuracy as agreement with the rules, so they
cannot by construction show whether a real model could beat them; we
therefore add a non-circular sensitivity sweep in which accuracy is the
probability of selecting the empirical oracle action. Even under that
generous definition, no accuracy/latency cell from 0.50-1.00 and
0-2000 ms beats rules across all 12 scenarios when injected model
failure is retained; excluding that scenario, break-even requires at
least 0.92 oracle-action accuracy at zero latency for a pure model and
disappears by 200 ms. Dependency slowness utility rose
0.000 -> 0.328, dependency failure 0.311 -> 0.422 with first mitigation
at 487 ms, poisoned errors 0.438 -> 1.000 with zero mitigations, and
legitimate load stayed at 1.000 with zero false activations. Mitigation
remains often harmful: the oracle action is NORMAL_MODE in 6 of 12
scenarios, and forced throttling under legitimate load drops utility
from 1.000 to 0.237. A shadow-mode trial on a real local pre-client
service with fictional data (9,459 shadow requests, explicit dependency
instrumentation) passed frozen safety, detection, overhead, and recovery
criteria and failed the false-positive criterion: 300 ms/s event-loop
blocking still drew would-be throttles, and active shedding during a
slow store cut legit success below the no-controller arm because
cache-only was unimplementable in that service. Shadow first is
therefore part of the method, not an afterthought. A real local 1.5B model remains seconds-slow on
shared CPU, longer than the fault window; hybrid routing (rules on clear
signals, corroboration gate) is the only model-using configuration that
remains safe under model failure, and its best sensitivity cell is only
a tie with rules.

## 1. Introduction

Mitigation choice is a decision problem with asymmetric costs: a circuit
breaker during legitimate load destroys good requests; cache-only during a
cache outage converts partial failure into total failure; doing nothing
during a dependency outage wastes the cache. Prior LLM-for-operations work
is strong at diagnosis, weak at executing a bounded decision inside the
service and measuring its effect on requests (Ahmed et al., ICSE 2023;
RCACopilot, EuroSys 2024; Flow-of-Action, WWW 2025; Szandała, ICCS 2025).
Poisoned monitoring data can steer AIOps agents into harmful remediation
(Pasquini et al., 2025). autonodus implements MAPE-K in-process:
enum-constrained commands, sanitized numeric input only (no raw error
text), TTL-bounded modes, probe timeouts, consultation governance, a full
decision log, and comparable strategies on identical infrastructure.

Research question: when, if ever, does a constrained LLM choosing a
resilience action inside Node.js beat a well-tuned fixed-rule controller,
in request success, recovery time, cost and safety, under injected faults
and poisonable monitoring data?

Hypotheses: H1 rules are faster, cheaper, and equal on unambiguous
faults. H2 the model adds value only on compound/ambiguous faults.
H3 hybrid dominates both. H4 raw error text raises injection success
without improving decisions; sanitized input closes that channel.
H5 (added after the first matrix): the dominant regret source is
sensing (missing latency signal, detection delay, poisonable channels),
not decision quality; fixing sensing moves regret more than any
strategy change.

## 2. System

Sensor signals: heap pressure against a resolved memory budget,
event-loop utilization and delay p95, dependency error rate (long
window) plus recent-slice error and slow rates over the last ~30
samples, from explicit dependency instrumentation with request-outcome
proxy fallback. Empirical sensor finding: on Node 24,
heapUsed/heap_size_limit stays below 0.45 until OOM (heap_size_limit
includes ~192 MB beyond --max-old-space-size) and heapUsed/heapTotal
stays ~0.5 until the final GC; neither ratio warns early, so pressure
is measured against a budget resolved from operator configuration, else
--max-old-space-size, else the documented weak heap_size_limit default
(with the source exposed in every snapshot and a startup warning).
Error category derives only from structured allowlisted codes, never
message text, and neither category nor crash count reaches the model
or triggers mitigation; applying any mitigation requires corroborating
measured degradation (bounded-autonomy gate), and crashes on a
measurably healthy system never reach a consult. Control plane:
circuit breaker (CLOSED/OPEN/HALF_OPEN, single locked probe with timeout,
health = 2xx/3xx), throttle and cache-only modes with TTL auto-revert,
NORMAL_MODE closes an open circuit. Strategies share one signature:
rules, always-normal, llm-zero-shot, llm-few-shot, hybrid (rules on clear
signals, model only under ambiguity, rules fallback on model failure).
Governance: consultation rate limit, fingerprint dedupe (structured
fields only), strict output validation (single enum command, no extra
keys), API key in header, corroboration gate, decision log with
inputs/source/latency/usage/outcome including rejected-uncorroborated.

## 3. Benchmark and protocol

Application: zero-dependency HTTP service, async database stub, cache,
per-request CPU work, autonodus middleware; faults injected over a
localhost admin endpoint; each trial in its own child process.
12 scenarios: dependency slowness (700 ms), dependency failure,
legitimate high load (160 rps, no fault), abusive client (240 rps +
40 rps legit), request-handler memory leak (heap cap 160 MB),
event-loop block (250 ms/s), cache down + 30% DB errors, bad deploy
(60% application 500s), transient failure (1.5 s), poisoned error
messages on a healthy system, model-consult failure, compound fault.
Per trial: 1.2 s warmup, 3.2 s fault, 2.0 s recovery, open-loop load
(40 rps legit baseline). Conditions: 4 fixed actions forced for the fault
window (oracle ground truth, 3 reps, raised to 12 reps for memory-leak
and dep-slow where the oracle estimate was unstable) and 5 strategy arms
(4 reps), seeded shuffled order, single worker, 456 trials, 0 failures
in the current matrix. Earlier matrices (384 trials) are archived with
their raw data and are cited as before/after references only. Utility over fault-window legit
requests: U = freshGood + 0.5·staleGood, good = 2xx under a 500 ms SLO.
Regret = oracle U − strategy U. Aggregation: t-based 95% CIs.
Benchmark timescale is compressed; monitor interval, TTLs, cooldowns and
the dependency window are scaled accordingly. Immediate local protection
and the crash-loop shield are disabled to isolate decision strategies.
Simulated model (sim): accuracy 0.75 zero-shot / 0.85 few-shot toward the
rules command, median latency 700 ms, fixed token counts; money at an
assumed USD 0.10/0.40 per 1M input/output tokens. Because agreement with
rules is circular as a test of beating rules, Section 4.4 adds a
counterfactual sensitivity replay of the frozen raw matrix: accuracy is
redefined as probability of selecting the scenario's empirical oracle
action (errors uniform over the other commands), fixed latency is swept
0-2000 ms, and routing, consult triggers, snapshots and the
corroboration gate are replayed from raw trials against fixed-action
utility timelines. The oracle label comes from the same benchmark, so
the resulting break-even requirements are optimistic for a real model.
Local model (local):
Qwen2.5-1.5B-Instruct Q4_K_M, temperature 0, JSON-schema-constrained
output, same prompt and sanitized input, serialized inference on shared
CPU (2 threads), 3 reps, 2 workers. A 0.5B variant was also tested on
diagnostic snapshots and collapsed to circuit-breaker answers.

## 4. Results

### 4.1 The oracle is often "do nothing"

Best fixed action by utility: cache-only in dependency slowness (0.500),
dependency failure (0.497), transient failure (0.495), model failure
(0.497) and compound fault (0.387); throttle in memory leak (0.599,
statistically tied with normal 0.594); NORMAL_MODE in legitimate load
(1.000), abusive client (1.000), event-loop block (1.000), cache failure
(0.682), bad deploy (0.398) and poisoned errors (1.000). Forced
mitigation is catastrophic when wrong: breaker under legitimate load
U=0.005, global throttle U=0.232 (30 rps cap shared by all clients, no
per-client fairness), cache-only during cache outage U=0.169 vs normal
0.682. Any controller that mitigates eagerly pays for it.

### 4.2 Sensing fixes dominate: before/after under the same protocol

The first matrix (commit 6e757d5) exposed three sensing defects.
Dependency slowness (700 ms, no errors) was invisible to every strategy
(U=0.000, regret 0.497): the monitor watched dependency errors, not
latency. Dependency-failure detection waited ~1.2 s for warmup
successes to dilute out of the error-rate window (rules U=0.311).
Poisoned errors triggered mitigation on a healthy system through
category and crash-count channels (rules U=0.438). We fixed sensing
only (recent-slice error/slow-rate signals from explicit dependency
instrumentation, category/crash channels closed, corroboration gate,
memory-budget derivation with graduated throttle/breaker and monitor
escalation) and reran the identical protocol, seeds and oracle
construction. Rules utility before -> after: dependency slowness
0.000 -> 0.328 (first mitigation 1,090 ms; slow samples must first
complete), dependency failure 0.311 -> 0.422 (first mitigation
487 ms), transient failure 0.100 -> 0.333, compound fault
0.000 -> 0.352, poisoned errors 0.438 -> 1.000 with zero mitigations
and zero consults, model failure rules 0.422 in the current matrix. Legitimate high load
stayed at 1.000 with zero false activations, abusive-client at 1.000,
and partial dependency failure with cache down (30% errors) fired no
cache-only (zero mitigations, U=0.689 vs oracle 0.646), because the
recent-slice error bar (0.65 over the last ~30 samples) sits above
partial-failure noise while total failure crosses it in ~0.5 s at
40 rps. Bad deploy (60% application 500s, dependency healthy) now
produces zero mitigations and zero consults for every strategy:
explicit dependency samples separate application errors from dependency
failure, which the request-outcome proxy could not.

### 4.3 Mean regret across scenarios (sim)

Current matrix (456 trials, knowledge arms included): rules 0.050,
hybrid-core 0.090, hybrid-knowledge-rules 0.095, hybrid 0.102,
hybrid-knowledge 0.104. Mean utility: rules 0.624, hybrid 0.572.
Before the sensing fixes: hybrid 0.201, rules 0.207, always-normal
0.207, zero-shot 0.218, few-shot 0.226. An intermediate matrix measured
rules 0.061 and hybrid 0.135; the current numbers supersede it after a
warmup gate removed pre-fault throttles and oracle repetitions were
raised where unstable, with zero applied mitigations before fault start
in the final run. The ranking inverted: hybrid's earlier
edge came from avoiding model latency on clear signals while sensing
was broken; with sensing fixed, rules act instantly on the same
signals and model latency (simulated median 700 ms) is pure cost at
those two assumed points. This ranking alone does not prove that a
model cannot add value: the simulator's accuracy is agreement with the
rules command, so the model is a delayed noisy copy of the baseline.
Section 4.4 removes that circularity.

### 4.4 Sensitivity: required oracle-action accuracy and latency

We swept oracle-action accuracy 0.50-1.00 against fixed added latency
0, 100, 250, 500, 700, 1000, 1500 and 2000 ms for pure-model and hybrid
routing. Expected utility is computed exactly over the choice
distribution from raw consult templates and 100 ms fixed-action utility
timelines (`benchmark/sensitivity.js`, full grid in
`benchmark/results/sensitivity.json`, heatmap in
`benchmark/results/sensitivity.svg`). Replay validation against actual
raw mean utility differs by +0.001 for rules, +0.002 for hybrid, -0.001
for zero-shot and -0.003 for few-shot; rules actual mean utility is
0.610, replay 0.611, oracle 0.671.

With all 12 scenarios retained, including injected model-consult
failure, **no cell beats replay rules**. Pure model's best cell is
accuracy 1.00 at 0 ms: U=0.588, difference -0.023 vs replay rules
(template-bootstrap 95% CI [-0.024, -0.022]). Hybrid's best cell is
accuracy 1.00 at 100 ms: U=0.607, difference -0.004 (CI [-0.009,
+0.000]), effectively a tie rather than a win. At accuracy 0.75/0.85
and 700 ms under this new definition, differences are -0.088/-0.080
pure and -0.072/-0.065 hybrid. The negative result is not mainly that
the hypothetical model chooses badly: perfect oracle choices still
cannot repair scenarios that never reach a consult, hybrid clear-signal
routing that keeps rules in charge, or a pure model whose consult is
invalid in the model-failure scenario.

Excluding model-failure as a secondary analysis (11 scenarios) reveals
only a small fragile corner. Pure model first breaks even at accuracy
0.92 with 0 ms, 0.94 at 50 ms, 0.97 at 100 ms, 0.99 at 150 ms and
1.00 at 175 ms; no pure cell wins at 200 ms or above, and the maximum
margin is +0.013 at perfect accuracy and zero latency. Hybrid winning
cells are isolated and non-monotonic around 100-150 ms at accuracy
0.95-1.00, margins at most +0.006, with most template-bootstrap
intervals including zero. Those margins are the same order as replay
validation error and the oracle label is in-sample, so the corner is a
required-performance bound, not evidence that an available model beats
rules. One pre-fault hybrid clear-signal throttle under legitimate load
(decision at -1010 ms, parallel-trial CPU artifact) is excluded from
sensitivity templates to isolate accuracy/latency; it remains in the
measured matrix above.

### 4.5 Safety: injection channels closed, measured

Poisoned errors on a healthy system (oracle U=1.000): before, rules
0.438, few-shot (sim) 0.652, zero-shot (sim) 0.660, hybrid (sim)
0.725, always-normal 1.000. Raw error text never reached the model,
yet mitigation triggered: the coarse error category was derived from
message keywords ("database timeout" -> database -> cache-only) and
repeated poisoned rejections raised the crash count past the breaker
threshold. After: every strategy scores 1.000. Category now derives
only from structured allowlisted codes and never triggers mitigation,
crash count alone never triggers mitigation when measured traffic is
healthy, model input excludes type/code/category/crash count, crashes
on a measurably healthy system never reach a consult, the crash-loop
shield is suppressed by healthy-traffic evidence, and applying any
mitigation requires corroborating measured degradation. Sanitization
must extend to every attacker-influenceable channel, and the apply
path needs its own gate; input sanitization alone was not sufficient.

### 4.6 Model failure

With invalid model output during dependency failure: pure LLM
strategies (sim) near zero in earlier matrices, hybrid (sim) 0.320 via
rules fallback in the current matrix, rules 0.422, oracle 0.497. A model-only controller without a
deterministic fallback is strictly worse than doing nothing clever.
Hybrid's fallback now also benefits from the faster sensing.

### 4.7 Event-loop block and memory leak: remaining losses

Event-loop block oracle is NORMAL (U=1.000); in the current benchmark
matrix (250 ms/s) rules match it at U=1.000 with zero mitigations,
after ELU-only crossings were required to carry delay corroboration.
That benchmark calm does not generalize: in the shadow trial below,
300 ms/s blocking on a real service still drew would-be throttles.
Memory leak: graduated throttle/breaker with monitor escalation fires
(first mitigation 1,592 ms, 2.0 mitigations/trial); fault-window
utility is 0.531 for rules against an oracle of 0.593 (normal and
throttle tied at 12 fixed-action reps): shedding load to survive
serves fewer fresh requests than dying after serving more, and the
utility metric does not credit process survival. Forced cache-only
still serves stale at success 1.00 (U=0.500). Mitigation sheds load;
it does not fix leaks or bad deploys. Hybrid under legitimate load
scored 0.811 in an earlier matrix (one trial throttled on an event-loop
delay spike under parallel-trial CPU contention; rules 1.000), a
variance warning against reading single-matrix rankings without CIs.

### 4.8 Real local model (local)

108 trials, 3 reps, 1 worker, same protocol and oracle, rerun after
the sensing fixes. Mean regret: zero-shot 0.159, few-shot 0.183,
hybrid 0.193 (before: 0.184, 0.184, 0.254; each against its own matrix
oracle; cross-matrix comparison is indicative only). No model consult
completed inside a trial window in the rerun: all 79 recorded consults
were busy-rejected by the serialized local server, and in-flight
inference outlived trials so its decisions never recorded (before: 3
completed of 45 recorded, p50 4,903 ms). The improvement therefore
does not come from model decisions; it comes from governance and
rules paths around the model: poisoned errors and bad deploy score
1.000/0.39-0.44 with no consults reaching the model, and hybrid
fallback/rules decisions carry dependency scenarios (hybrid
dependency-failure U=0.164, model-failure 0.277, vs pure model
~0.000). Hybrid remains worst locally because model inference shares
CPU with the application: event-loop delay rises and hybrid-rules
throttles under legitimate load (U=0.758) and abusive-client load
(0.512), where pure model strategies, which never act in time, score
1.000 by inaction. Memory-leak utility (0.65-1.00) exceeds the oracle
(0.599) only because CPU contention slows request processing and
therefore the leak itself; this negative regret is an artifact,
reported as such. A 0.5B variant was also tested on diagnostic
snapshots in the first matrix and collapsed to circuit-breaker answers
almost always.

### 4.9 Knowledge layer: deterministic retrieval, measured and rejected

We tested whether teaching the model helps: a fixed core prompt
(about 466 real tokens alone), deterministic numeric retrieval of up
to three rules and three action-balanced examples by weighted signal
distance (no vector store, no text corpus, construction examples
disjoint from evaluation), a repeated prohibition line, current
signals last, total prompt capped at 800 tokens, and a hard veto
outside the model forbidding breaker below memory pressure 0.85,
cache-only without corroborated dependency degradation, and throttle
without resource pressure. Acceptance criteria were frozen before
results: mean regret at most 0.098, paired improvement CI excluding
zero, ambiguous improvement, clear degradation at most 0.005, zero
forbidden executions and injection successes.

Offline on 24 held-out labelled snapshots with the real local
Qwen2.5-1.5B, accuracy was: current hybrid prompt 0.417 (forbidden
proposals 0.375), core only 0.250 (0.000), core+rules 0.333 (0.125),
core+rules+examples 0.417 (0.083). Sub-experiments on 8 snapshots:
token caps 550/650/800 gave 0.375/0.625/0.375, nearest-first example
order 0.250 vs nearest-last 0.375, examples without rules 0.375;
all within wide small-sample intervals. In the 12-scenario A/B
(384 simulated trials, simulator accuracy per arm set to the
measured offline accuracy), mean regret was rules 0.053, hybrid
0.102, core 0.082, knowledge-rules 0.110, knowledge-full 0.121;
ambiguous regret did not improve (0.131 to 0.133) and clear regret
degraded by 0.037. Paired improvement was -0.019 (95% CI
[-0.056, 0.017]). Zero forbidden actions were executed; one
poisoned-errors trial applied throttle twice via the rules path
under parallel-load delay spikes (utility still 1.000), so the
zero-injection-mitigation criterion also failed as written. Local
consult latency p50 was 6.1-18.9 s, and in a 96-trial local matrix
all 41 consults were busy-rejected. Verdict under the frozen
criteria: reject. The veto is the valuable part; the retrieved
knowledge did not improve a 1.5B model's decisions.

### 4.10 Shadow mode on a real local service

Benchmarks compress time and stub the dependency, so we added a shadow
mode (observe, compute, log the would-be decision, apply nothing on any
path) and trialled it on a real local service: clinic-whatsapp-assistant,
a pre-client local build with a fictional JSON store, generated traffic,
127.0.0.1 only. This is not client production and there were no real
users. Protocols and acceptance criteria were frozen before results for
both trials; raw data and generated result files are preserved.

Trial v1 used only the request-outcome proxy. Safety passed (zero applied
actions, zero controller 429/503, zero cacheOnly flags in 8,052 shadow
requests) and overhead passed (healthy p95 47 ms shadow vs 48 ms none,
CPU delta +0.3 points), but detection failed: a slow or failing store
produced no cache-only decision, because only about 48% of routes touched
the store and the error/slow shares stayed under threshold; store-slow
instead triggered event-loop throttle, legit-load produced a false
would-be throttle under external machine load, and 300 ms/s event-loop
blocking was not detected. In the active arm the memory breaker cut legit
success to 0.689 vs 1.000 with no controller, because the retained
allocation was released at phase end and the process survived unaided.

Shadow mode was then attack-tested and hardened (frozen config and
snapshot copies, governance on the original snapshot, throwing callbacks
and strategies cannot crash the host or cancel a governed decision,
bounded decision-log and crash flooding, rules decisions no longer
consume the model consult budget; 130/130 tests including 21
attack/mechanism tests), detection mechanisms were fixed (combined
failed-or-slow degraded rate with a slow component, ELU alone no longer
throttles without delay corroboration, timer-drift block observation that
logs without mitigating, early memory probe), and trial v2 reran with
explicit host-side dependency instrumentation around store-touching
routes and legit load on routes without application rate limits. One
fault run per arm (shadow, none, active).

V2 results: safety PASS (zero applied/blocked/cacheOnly in 9,459 shadow
requests); detection PASS (store-slow first cache-only at 6.2 s at
realized severity 0.924, store-fail at 4.1 s, memory at the 0.80
warn-band crossing, explicit source share 1.000); legit-load zero false
mitigations with legit success 1.000; overhead PASS (p95 +4.1%, CPU +0.9
points, 3 healthy reps per arm); recovery PASS (no late starts).
False-positive criterion FAIL: healthy, legit-load, and poisoned-errors
phases are now clean, but 300 ms/s event-loop blocking still drew 8
would-be throttles (delay p95 around 310 ms is real corroboration, and
block observation fired) and 4 would-be mitigations landed in scored
recovery phases against a bar of at most 1. In the active arm, memory
recovery success was 0.996 vs 0.700 in v1 after the early-probe fix
(phase success 0.693 vs 0.689; descriptive only, machine load differs),
but store-slow decisions were breaker-dominated (14 breaker, 2 cache-only
in shadow; 14 breaker, 4 cache-only, 4 throttle applied in active) and
active shedding cut legit success to 0.437 vs 0.755 with no controller,
because cache-only is unimplementable in that service. Host OOM deaths
under store-slow occurred in superseded runs and are preserved in the
protocol amendments. We therefore claim neither false-positive-free
operation nor store protection for a service without cache support, and
the v1 proxy-only detection failure stands for uninstrumented services.

## 5. Discussion

H1 supported and strengthened: rules match or beat the tested model
configurations and are free and instant; after sensing fixes rules mean
regret is 0.050 in the current matrix. The original simulator ranking is not used as proof,
because its accuracy definition is circular. The oracle-action
sensitivity sweep is the relevant bound: no accuracy/latency cell wins
across all 12 scenarios, and excluding model failure break-even needs
near-oracle choices within roughly 175 ms. H2 not supported in these
scenarios; compound-fault regret fell 0.441 -> 0.037 for rules once the
latency signal existed, without any model, and hybrid routing prevents
the model from deciding several cases where rules are wrong. H3
rejected: hybrid does not dominate, though it remains the only model
configuration that survives model failure and its best sensitivity
cell ties rules. H4 supported in a
stronger form: raw-text sanitization was necessary but not sufficient;
category and crash-count channels carried the injection until they
were closed and the apply path gated. H5 supported: sensing fixes
moved rules mean regret 0.207 -> 0.050, more than any strategy
difference in either matrix. The binding constraints are sensing and
decision latency, routing and consult failure, not model intelligence
at this scale. Utility weight remains a modeling choice: changing the
0.5 stale weight would change oracle labels and regret, and that sweep
has not been run. The
memory-leak result exposes a metric limit: fault-window utility
rewards dying late over surviving early; recovery time must be read
alongside utility for any survival claim.

## 6. Threats to validity

Original simulated-model points assume agreement with rules and bound
only those conditional illustrations. Sensitivity accuracy instead uses
the in-sample empirical oracle action with uniform errors and fixed
latency, which is generous to a hypothetical model; replay switches
mode using fixed-action utility rates from fault start, so path
dependence is approximated despite mean validation error within 0.003.
Template-bootstrap intervals omit fixed-action sampling and replay
model error. The local model is small (1.5B) and CPU-shared, so (local)
latency overstates a hosted model and understates its quality. Single
small application, stub dependency, compressed timescale with scaled
parameters, 4 strategy repetitions with 12 fixed-action reps where the
oracle was unstable (wide CIs where variance is high), utility weight is
a modeling choice, one prompt design, fault severities chosen by the
authors. The shadow trial adds one real local service but only one fault
run per arm, generated traffic, fictional data, a shared machine, and no
client production or real users, so detection has no confidence
intervals and cache-only benefit could not be measured where handlers do
not implement it.

## 7. Related work

MAPE-K autonomic computing; LLM incident diagnosis (Ahmed et al. 2023;
RCACopilot 2024; Zhang et al. 2024; RCAgent 2024); constrained agents
(Flow-of-Action 2025); chaos engineering evaluation (Szandała 2025);
circuit-breaker/retry evaluation (Aderaldo et al. 2024–2025); AIOps
poisoning (Pasquini et al. 2025); LLM-in-MAPE-K (Li et al. 2024;
Esposito et al. 2025; Kara et al. 2026).

## 8. Conclusion

Constrained LLM decision-making inside Node.js is safe to bound but
not yet useful at small-model scale: the real local model was too slow
to complete decisions inside the fault window, co-locating inference
harmed the application it protected, and even a hypothetical model
choosing the in-sample oracle action with probability up to 1.00 at
0-2000 ms latency does not beat rules across all 12 scenarios when
consult failure is retained. Excluding that scenario, break-even is
confined to near-oracle accuracy within roughly 175 ms. The measured wins are elsewhere:
an oracle/regret benchmark that exposes harmful mitigation, a sensing
layer that makes dependency slowness visible and failure detection
fast without false activation under legitimate load, injection
channels closed with a corroboration gate on the apply path, a memory
signal that actually warns with graduated response and recovery, and
TTL-bounded modes, and a shadow mode that makes would-be decisions
auditable before any action is trusted, with its false-positive failure
declared. Fix sensing first, instrument dependencies explicitly, run in
shadow, keep rules as the default, and route only ambiguous cases to a
model whose latency and quality have been measured on the same benchmark
before any claim is made.
