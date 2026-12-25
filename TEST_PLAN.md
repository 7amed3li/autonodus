# autonodus test plan and knowledge-layer edge cases

Date: 2026-12-24. Base commit fbce23f (35/35 committed tests).
Written by the test agent while the knowledge layer was being built in
the same tree. Executed additions live in
`test/knowledge-edge.test.js` (29 tests, all pass, 0 todo).

## Fix status 2026-12-24 (test-fix agent)

All 9 confirmed defects BUG-1..9 below are FIXED and their todo
markers removed only after passing tests. Evidence: edge suite
29/29, knowledge+edge+sensor-strategies 57/57, full suite 88/88
pass, 0 fail, 0 todo. Extra probes: NaN budget prompt 693 tokens
(cap 800); bogus mode/exampleOrder throw TypeError; 3,000 seeded
snapshots miss the negative example 0 times in full and examples
modes, max prompt 742 tokens; long `monitor:`+5,000-char trigger
(now exact allowlist incl. `monitor:eventLoop`) yields a 693-token
prompt instead of throwing; pure llm-knowledge veto returns
command null vetoed; hybrid consult-throw falls back to rules;
consultGemini build failure returns null; shadow failure cannot
break execution; applyVeto rejects unknown and empty commands;
maxRules/maxExamples 99 clamp to <=3/3 and -1 to 0/0. No fix
regressed the suite, so nothing was reverted.

## Current coverage map

| File | Tests | Covers |
|---|---|---|
| test/control-plane.test.js | 7 | breaker states, probe lock/timeout, TTL modes, NORMAL_MODE closes breaker |
| test/integration.test.js | 11 | live HTTP middleware, 503/429/cache-only flag, dedupe, dispose, listener isolation |
| test/sensor-strategies.test.js | 17 | memory budget, sanitize, classify/fingerprint, dependency stats, rules, hybrid clear/ambiguous/fallback, validateCommand, monitor hysteresis/escalation, corroboration gate |
| test/knowledge.test.js | 11 | core size, deterministic retrieval nearest rule, balanced examples, token cap by mode/budget, below-floor throw, poison fields excluded, veto regions, fingerprint bounds, hybrid veto, shadow, clear signals never consult |
| test/software-hardening.test.js | 7 | added by hardening agent, not reviewed here |
| test/knowledge-edge.test.js | 29 | this plan: veto boundaries, veto-vs-rules grid, fail-safe inputs, determinism, order, token sweep, injection, hybrid veto/fallback/shadow edges |

## Gaps found by probing (all numbers measured 2026-12-24)

### Confirmed defects (all fixed 2026-12-24, see Fix status above)

- BUG-1 Token cap breakable: `budgetTokens: NaN` makes the cap NaN
  and yields an 829-token prompt against the 800 cap. Acceptance
  criterion 4 (prompt <= 800 on every consult) fails on this input.
- BUG-2 Unknown mode silent: `mode: "bogus"` builds a core-only
  prompt (530 tokens, 0 rules, 0 examples) and logs mode "bogus" in
  the selection. A typo in benchmark wiring would silently run the
  wrong arm and label it as requested.
- BUG-3 Negative example trimmed away: retrieval always includes a
  NORMAL_MODE example, but token trimming drops examples from the
  front (farthest first), and the negative is farthest often enough
  that 1,026 of 3,000 seeded random full-mode prompts (34.2%) contain
  no negative example. The design requires one in the prompt the
  model actually sees. Related: full mode at the 800 cap always
  renders 3 rules / 2 examples (2,000/2,000 and 3,000/3,000 seeded
  snapshots); the third example never survives, so the A/B "full"
  arm is effectively a 2-example arm. That is within the 2-3 design
  range but must be stated in results, and trimming should protect
  the negative example first.
- BUG-4 Injection surface in sanitizeForModel: `trigger` passes
  through raw (a 5,000-char or instruction-bearing trigger enters the
  knowledge prompt verbatim; long enough triggers also blow the cap
  and throw), and `dependencySamples` / `dependencyRecentSamples`
  pass through unvalidated (string/object values reach the prompt
  JSON). Internal callers pass fixed trigger strings today, but
  `decide(snapshot, trigger)` is a public entry point, and the
  contract is "measured numeric signals only". Fix: allowlist trigger
  values, coerce counts to finite numbers.
- BUG-5 Pure LLM knowledge path has no veto: `createLlmStrategy`
  with `knowledgeMode` returns a forbidden breaker/cache/throttle
  command unchanged (`vetoed: false`); only the hybrid applies
  `applyVeto`. `resolveStrategy` does not expose a pure
  llm-knowledge arm today, but the exported factory does, and the
  index corroboration gate is coarser than the veto (it would allow
  cache at recentErr 0.5 and throttle at memory 0.8 regardless of
  which action the region forbids).
- BUG-6 Failure paths throw instead of falling back to rules:
  a throwing consult propagates out of the hybrid (no rules
  fallback); `consultGemini` builds the knowledge prompt outside its
  try block, so a below-floor budget throws instead of returning
  null; shadow mode builds its prompt in the executed path, so a
  shadow budget below the floor breaks the real decision. In
  `createHealer` the throw is caught and logged invalid with no
  command applied, which is safe but loses the rules decision the
  hybrid promises on model failure.
- BUG-7 `applyVeto` passes unknown commands through unchanged.
  Upstream `validateCommand` blocks them today; the veto is the last
  line and should reject anything outside the enum.
- BUG-8 Unknown `exampleOrder` silently behaves as nearest-last.
  The order sub-experiment depends on this flag meaning what it
  says; a typo would run the control arm twice.
- BUG-9 Retrieval caps not clamped: `maxRules: -1` returns 8 rules
  (slice semantics), `maxRules/maxExamples: 99` returns 9 rules and
  9 examples with duplicate actions, breaking balance. Internal
  callers pass defaults today; clamp to 3/3 in the function.

### Design conflicts needing an owner decision, not just a fix

- Budget sub-experiment impossible as specified:
  KNOWLEDGE_PROTOCOL.md plans knowledge budgets 0/200/400/800, but
  core + prohibition + signals alone estimate 530 tokens, so budgets
  0/200/400 throw. Either redefine budget as retrieved-content
  tokens on top of the core, or change the arms to 530/600/700/800.
  Decide before wiring the sub-experiment, and record it in the
  protocol; do not discover it mid-run.
- Retrieved rules conflict with each other: over 5,000 uniform-random
  snapshots, 4,692 (93.8%) retrieved sets recommend more than one
  action or contain a rule forbidding another retrieved rule's
  action. Uniform random overstates realistic conflict, but the
  research design said explicit conflict is resolved in code and
  never sent to the model; currently no conflict resolution exists
  in retrieval. Measure conflict rate on the ambiguous benchmark
  scenarios and decide: priority table in code, or document that
  conflicting retrieved rules are part of the treatment.
- Veto cache threshold vs rules threshold: veto allows cache-only at
  recentErr >= 0.5, rules require >= 0.65, core prompt says cache at
  >= 0.5, rule R3 says partial errors 0.2..0.5 mean NORMAL. A model
  choosing cache at recentErr 0.5-0.64 is neither vetoed nor
  rules-consistent, in the region where cache-only measured harmful
  at 0.3. Align the three numbers or document why the model gets a
  wider gate than rules.
- Crash-idle exception: rules breaker on repeated crashes with no
  measured traffic; veto forbids breaker below memory 0.85. Hybrid
  outcome is still the rules breaker via fallback, but the log
  records a veto of the correct action. Exempt the crash-idle region
  in `forbiddenActions` or document the log semantics.
- Token cap is an estimate: `estimateTokens` is chars/3.5. The
  acceptance criterion says prompt <= 800 tokens on every consult;
  the benchmark must log real prompt token counts from model usage
  metadata and check the cap against those, not only the estimate.

## Edge-case list by area

Veto (executed): exact boundaries 0.849/0.85 breaker, cache samples
19/20 and rate 0.49/0.5 recent, 9/10 and 0.5 long, throttle
0.799/0.8, 0.899/0.9, 249/250; veto never forbids the rules command
over a 2,240-point signal grid; NORMAL/null pass; unknown command
(BUG-7); NaN/Infinity/string/negative signals fail safe with all
mitigation forbidden.

Retrieval (executed): determinism over 100 runs; key-order
invariance; poisoned extra fields do not change selection; balance
plus negative over 500 seeded snapshots; nearest-first is exact
reverse of nearest-last with nearest in recency position; bogus
order (BUG-8); cap clamping (BUG-9).

Token cap (executed): 500 seeded snapshots x 3 modes all <= 800 with
core prefix; budget above cap clamped; NaN budget (BUG-1); bogus
mode (BUG-2); negative-example survival (BUG-3); selection-log
completeness (version, 16-hex fingerprint, ids, finite distances).

Injection (executed): errorMessage/errorCategory/errorCode/errorType/
crashesInWindow/requestId absent from prompt; trigger passthrough
(BUG-4); unvalidated sample counts (BUG-4).

Hybrid (executed): each forbidden command vetoed to rules with usage
preserved; pure llm-knowledge veto (BUG-5); consult throw (BUG-6);
consultGemini build failure (BUG-6); shadow cannot break execution
(BUG-6).

Not yet executed, for the owning agents:
- End-to-end through createHealer: decision log carries knowledge
  selection, vetoed flag, shadow block; dispose during an in-flight
  knowledge consult; consult rate-limit/dedupe interaction with
  hybrid-knowledge; immediate local protection plus later veto.
- Benchmark wiring: each arm name resolves to the intended
  knowledgeMode/budget/order (guard against BUG-2/BUG-8 class typos
  with an assertion in run.js); real prompt tokens logged per consult
  and checked <= 800; forbidden-action counter reads executed
  commands, not model proposals.
- Local-model sub-experiments: example order and budget arms on the
  real Qwen2.5-1.5B with completion rate inside the fault window;
  invalid-output rate per arm.
- Concurrency: parallel consults sharing one hybrid instance;
  retrieval purity under concurrent calls (no shared mutable state
  expected, prove it).
- Knowledge content: every rule/example id unique; example signals
  inside 0..1; fingerprint changes when any rule/example/core text
  changes; construction examples disjoint from benchmark scenario
  parameters (assert numerically, not by comment).

## Suite health notes

- First full run during this review: 46 tests, integration file
  reported a pending-promise failure after 22s; second run 45/46
  with only the strategy-shape test failing (fixed by the knowledge
  agent minutes later). Treat integration timing as flaky under
  parallel agent load; a red integration file alone is not proof of
  a regression, rerun it isolated before acting.
- Run edge suite alone: `node --test test/knowledge-edge.test.js`
  (29 tests, all pass, 0 todo after fixes).
