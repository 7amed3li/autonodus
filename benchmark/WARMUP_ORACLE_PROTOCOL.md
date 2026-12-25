# Warmup-gate and oracle-stability protocol (fixed before run, 2026-12-24)

## Problem from commit 8145d19 raw data
- Two pre-fault mitigations remained in the single-worker clean rerun:
  rules/poisoned-errors at -1193 ms (utility 1.000) and
  hybrid-knowledge/abusive-client at -1006 ms (utility 0.226 vs 1.000
  in its other reps). Both decisions: trigger monitor:eventLoop,
  command ACTIVATE_THROTTLE, eventLoopUtilization exactly 1,
  eventLoopDelayP95Ms 0.001 / 118.817, dependencySamples 0,
  memoryPressure 0.004.
- Cause: the first monitor tick (100 ms in the benchmark app) takes a
  sensor snapshot whose ELU window starts at Sensor construction and
  therefore includes synchronous process startup, so ELU reads 1.0 on
  a healthy process. Delay p95 does not corroborate harm.
- Oracle instability at 3 fixed reps: memory-leak fixed throttle
  0.729 ±0.583 (reps 0.594/0.594/1.000), dep-slow fixed cache-only
  0.454 ±0.182 (reps 0.369/0.500/0.492).

## Fix under test
Monitor event-loop confirmation gate: an ELU-only crossing must
persist for 2 consecutive ticks before firing; delay p95 >= 250 ms
fires immediately (corroborated harm, protection not delayed).
Regression test reproduces the exact warmup snapshot shape.

## Run design (frozen before execution)
- Same 12 scenarios, same 5 strategy arms (rules, hybrid, hybrid-core,
  hybrid-knowledge, hybrid-knowledge-rules), 4 strategy reps.
- Fixed actions: 3 reps default; memory-leak and dep-slow raised to
  12 reps per fixed action via --fixed-reps-map.
- Total trials: 12 scenarios x (5x4 strategy) = 240, plus fixed
  10x12 + 2x48 = 216; total 456. Single worker, simulated model,
  no model server, quiet machine, seeded shuffle unchanged.
- Previous raw/summary archived as raw-clean-post-security.jsonl /
  summary-clean-post-security.json before overwrite.

## Acceptance criteria (frozen)
1. Zero applied mitigations before fault start across all trials.
2. Oracle stability: 95% CI half-width of the winning fixed action
   <= 0.10 in both memory-leak and dep-slow at 12 reps. If the
   winning action changes vs the 3-rep estimate, that is reported as
   evidence the old oracle was noise, not hidden.
3. Tests pass before and after.
4. Only if 1 and 2 pass may a post-security regret number be claimed;
   otherwise regret is documented as observed-only and the
   pre-security numbers remain the reference.

## Amendment after v1 run (documented before v2 run)
V1 (confirmation ticks only): 456 trials, 0 failed, 3508 s. Oracle
stability passed decisively at 12 reps: memory-leak throttle
0.594 ±0.000 (normal 0.592 ±0.002, a near tie), dep-slow cache-only
0.499 ±0.002. But criterion 1 failed: one pre-fault throttle remained
(compound/rules rep1 at -977 ms, ELU 0.939, delay 112.525 ms), because
startup saturation persisted across two 100 ms windows. V1 raw/summary
archived as raw/summary-warmup-gate-v1. Fix v2 adds a 2000 ms ELU-only
warmup gate after monitor start (severe delay still immediate), same
run design and acceptance criteria, rerun in full.
