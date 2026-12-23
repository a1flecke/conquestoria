#!/usr/bin/env bash
# #1934: is an AI change better, or was it luck? Plays the same new seeds with an earlier revision's AI and with this
# worktree's, then says for each scorecard measure how often luck alone would give a difference that large.
#
#   ./scripts/run-with-mise.sh yarn test:ai-paired <git-ref>     # e.g. origin/main; the working tree is "current"
#
# Settings (environment): PAIRED_SEEDS_SCENARIOS=a,b  PAIRED_SEEDS_COUNT=<per scenario>  PAIRED_SEEDS_ROUNDS=<trial run>
#
# Finished games are kept in .verification/paired-seeds/ under a hash of the code that played them, so a stopped run
# continues where it was and a second experiment on the same baseline replays only its own side. Explicit-run only and
# never a gate, like the arena whose frozen tree it shares. Do not edit src/ or tests/ while it runs: a game played
# across an edit is refused. How to read the report: docs/ai-campaign-diagnostics.md.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ "$#" -ne 1 ] || [ "${1#-}" != "$1" ]; then
  echo "usage: $0 <git-ref of the baseline>" >&2
  exit 2
fi

./scripts/prepare-arena-baseline.sh "$1"

# A game that crashes (1) costs its own seed, which the report names. Any other failure (75: no slot) stops here.
crashed=0
for side in baseline current; do
  echo "paired seeds: playing $side"
  status=0
  PAIRED_SEEDS_SIDE="$side" sh scripts/run-with-capacity-slot.sh paired-seeds -- \
    vitest run --config vitest.arena.config.ts --maxWorkers=3 simulation/arena/paired-seeds-1.test.ts \
    simulation/arena/paired-seeds-2.test.ts simulation/arena/paired-seeds-3.test.ts || status=$?
  [ "$status" -le 1 ] || exit "$status"
  [ "$status" -eq 0 ] || crashed=1
done

PAIRED_SEEDS_REPORT=1 sh scripts/run-with-capacity-slot.sh paired-seeds -- \
  vitest run --config vitest.arena.config.ts simulation/arena/paired-seeds-report.test.ts
cat .verification/paired-seeds/report.md
exit "$crashed"
