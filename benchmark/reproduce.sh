#!/usr/bin/env bash
# One-command reproduction of the autonodus benchmark numbers.
#
# Full run: the current 456-trial simulated-model matrix exactly as frozen
# in benchmark/WARMUP_ORACLE_PROTOCOL.md (12 scenarios, 5 strategy arms x
# 4 reps, fixed actions 3 reps with memory-leak/dep-slow raised to 12,
# single worker). It took about 58 minutes on the author's machine.
# Simulated-model numbers are conditional on the documented simulator in
# benchmark/lib/sim-llm.js; they are not real-model evidence. The real
# local model run is separate (benchmark/README.md; needs the GGUF model
# file and llama-cpp-python, not downloaded here).
#
# Non-destructive: everything is written under benchmark/results/repro/.
# Archived raw data and RESULTS.md are never overwritten. RESULTS.md also
# carries two appended sections (post-security rerun, warmup gate) that
# report.js does not generate; the repro report is the generated part.
#
# REPRO_QUICK=1 runs a 1-rep smoke matrix instead. Its numbers are NOT
# comparable to RESULTS.md; it only proves the pipeline runs.
set -euo pipefail
cd "$(dirname "$0")/.."
node --version
npm test
mkdir -p benchmark/results/repro
if [ "${REPRO_QUICK:-0}" = "1" ]; then
  echo "REPRO_QUICK=1: smoke matrix, numbers not comparable to RESULTS.md"
  node benchmark/run.js --reps 1 --fixed-reps 1 --workers 1 \
    --out benchmark/results/repro/raw-quick.jsonl
  node benchmark/analyze.js benchmark/results/repro/raw-quick.jsonl \
    benchmark/results/repro/summary-quick.json \
    > benchmark/results/repro/summary-quick.txt
  echo "Done (quick). See benchmark/results/repro/summary-quick.txt"
  exit 0
fi
node benchmark/run.js --reps 4 --fixed-reps 3 \
  --fixed-reps-map memory-leak:12,dep-slow:12 --workers 1 \
  --out benchmark/results/repro/raw.jsonl
node benchmark/analyze.js benchmark/results/repro/raw.jsonl \
  benchmark/results/repro/summary.json \
  > benchmark/results/repro/summary.txt
node benchmark/report.js benchmark/results/repro/summary.json \
  benchmark/results/repro/RESULTS.md
echo "Done. Compare benchmark/results/repro/RESULTS.md with RESULTS.md"
echo "(RESULTS.md has two extra appended sections; see header of this script.)"
