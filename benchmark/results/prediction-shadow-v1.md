# Shadow prediction results

Generated 2026-12-24T00:55:50.182Z. Synthetic slow-degradation traces only;
shadow mode, zero actions executed. Protocol: `PREDICTION_PROTOCOL.md`.
Train 240 traces, validation 120, test 240
(held-out seeds, shifted parameter ranges).

| Policy | Mean regret | False alerts/hour | Recall | Median lead (s) | p10 lead (s) |
|---|---:|---:|---:|---:|---:|
| Rules | 1.000 | 0.00 | 1.000 | 0 | 0 |
| EWMA | 2.397 | 0.00 | 0.592 | 13 | 2 |
| Predictor p>=0.50 | 0.485 | 3.00 | 1.000 | 27 | 6 |
| Predictor tuned 0.3 (validation) | 0.362 | 3.60 | 1.000 | 41 | 23 |

Regret difference predictor minus EWMA: -1.912 (95% paired
bootstrap CI -2.429 to -1.454).
Predictor minus rules: -0.515 (CI -0.665 to
-0.371).

Calibration (test, 10196 samples): base rate 0.141,
Brier 0.069 vs base-rate Brier 0.121,
ECE 0.074.

Acceptance (fixed before test): **FAIL**
- regretBelowBoth: pass
- ciExcludesZeroVsEwma: pass
- falseAlertsWithin25PctOfEwma: FAIL
- medianLeadAtLeast10: pass
- brierBelowBaseRate: pass

Negative result: predictor stays unintegrated and rules remain default.
