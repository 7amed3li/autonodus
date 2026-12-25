# Prediction shadow-layer protocol

Written before running the prediction evaluation on 2026-12-24.

## Scope and safety

- Shadow only: the predictor records probabilities and hypothetical alerts.
  It has no reference to the control plane and cannot execute an action.
- Inputs are measured numbers only. Error text, user text and raw logs are
  not inputs.
- Zero runtime dependencies.

## Events and horizon

Each probability is for a defined event within the next 60 seconds:

- memory: `memoryPressure >= 0.85`
- dependency: recent dependency error rate or slow rate `>= 0.65`
- saturation: event-loop utilization `>= 0.90` or delay p95 `>= 250 ms`

## Model

Per event type: Holt level/trend and estimated time to threshold, EWMA of
one-step forecast residuals, positive CUSUM on residuals, and a small
logistic model. Logistic weights are fitted on training traces only.
Platt scaling is fitted on separate validation traces only. Test traces use
held-out seeds and shifted parameter ranges.

The traces are synthetic signal traces, not production data. They test the
mechanism and failure modes; they do not establish production accuracy.

## Slow-degradation and healthy families

Event families: slow memory leak, dependency latency/error ramp, gradual
saturation, and compound mild degradation.

Healthy families: seasonal load, baseline step after deploy, transient
spike that recovers, and stable partial dependency errors below the event
threshold.

## Baselines

- Rules: alert only when a current measured threshold is crossed.
- EWMA: alert when an EWMA of normalized risk crosses its fixed threshold.
- Predictor: alert at calibrated probability `>= 0.50` (primary, fixed
  before test). A validation-tuned threshold is reported only as secondary.

An alert starts a 60-second cooldown. An alert is false if no event of any
type occurs within the following 60 seconds. Warning lead is event time
minus the first alert in the 60 seconds before the event.

## Metrics

- False alerts per hour
- Event recall and missed events
- Median and p10 warning lead among detected events
- Brier score and expected calibration error (ECE), sampled every 5 seconds
- Episode regret cost: `falseAlerts * 1 + missed * 10 +
  max(0, (30 - leadSeconds) / 30) * 2` for detected events. The oracle cost
  is zero: it alerts 30 seconds before each event and never on healthy
  traces. Lower regret is better.
- Paired bootstrap 95% confidence interval for regret differences on the
  same test traces.

## Acceptance criterion, fixed before test

The shadow layer is considered promising only if all hold on test traces:

1. Mean regret is below both rules and EWMA, and the paired bootstrap 95%
   interval for predictor-minus-EWMA regret excludes zero.
2. False alerts per hour are no more than 25% above EWMA.
3. Median warning lead is at least 10 seconds.
4. Brier score is below the test base-rate Brier score.

If any criterion fails, the result is documented as negative, the predictor
stays unintegrated, and rules remain the default. Passing this synthetic
test still does not authorize automatic action; the next gate is shadow
observation on a real service.

## Iteration 2, written after v1 failure and before v2 test

V1 failed acceptance: predictor mean regret 0.485 vs rules 1.000 and EWMA
2.397, median lead 27 s, but 3.00 false alerts/hour vs EWMA 0. Every
step-healthy and transient-healthy test trace produced one false alert.
V1 files are preserved as `prediction-shadow-v1.*`; its test seeds are not
reused for the v2 verdict.

One repair hypothesis: require probability persistence for k consecutive
seconds before alerting, filtering step changes and transient spikes.
k is selected from {1, 3, 5, 10, 15} on validation traces only, with the
probability threshold still fixed at 0.50. The EWMA baseline is also made
fairer: alpha and limit scale are selected on validation only. V2 test uses
new seeds. The acceptance criteria above are unchanged. If v2 fails, the
predictor stays unintegrated and the negative result stands.
