# Shadow prediction results

Generated 2026-12-24T00:56:30.755Z. Synthetic slow-degradation traces only;
shadow mode, zero actions executed. Protocol: `PREDICTION_PROTOCOL.md`.
Train 240 traces, validation 120, test 240
(held-out seeds, shifted parameter ranges).

| Policy | Mean regret | False alerts/hour | Recall | Median lead (s) | p10 lead (s) |
|---|---:|---:|---:|---:|---:|
| Rules | 1.000 | 0.00 | 1.000 | 0 | 0 |
| EWMA (validation alpha 0.3, limit scale 0.9) | 0.286 | 0.55 | 1.000 | 30 | 10 |
| Predictor p>=0.50, persistence 1s (validation) | 0.480 | 3.00 | 1.000 | 28 | 7 |
| Predictor tuned 0.3 (validation) | 0.331 | 3.40 | 1.000 | 42 | 26 |

Regret difference predictor minus EWMA: 0.193 (95% paired
bootstrap CI 0.079 to 0.309).
Predictor minus rules: -0.520 (CI -0.665 to
-0.371).

Calibration (test, 10203 samples): base rate 0.141,
Brier 0.069 vs base-rate Brier 0.121,
ECE 0.077.

Acceptance (fixed before test): **FAIL**
- regretBelowBoth: FAIL
- ciExcludesZeroVsEwma: FAIL
- falseAlertsWithin25PctOfEwma: FAIL
- medianLeadAtLeast10: pass
- brierBelowBaseRate: pass

Negative result: predictor stays unintegrated and rules remain default.
