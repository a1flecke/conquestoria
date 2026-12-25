#!/usr/bin/env bash
# #1007 — the LOCAL wall-clock performance reporter.
#
# Runs the perf fixtures + operations, records `performance.now()` durations
# AND the deterministic algorithmic counts to `.verification/perf/`. Wall-clock
# is machine-dependent and is NEVER a merge gate: this is not part of
# `yarn test`, `test:regular`, `test:intensive-simulations`, `verify:push`, the pre-push hooks, the
# production build, or CI. `tests/scripts/perf-isolation.test.ts` guards that.
#
# The machine-INDEPENDENT algorithmic budgets live in
# `tests/perf/algorithmic-budgets.test.ts` and run in the intensive-simulations local tier.
#
#   yarn perf:report                 # full report
#   yarn perf:report -- -t findPath  # one area
#
# It waits its turn as a `long` job of the local scheduler (run-with-mise.sh admits the `perf-report` label, #2085):
# timings measured beside another suite are not worth reporting. The scheduler admits it before the runaway ceiling
# starts, so the ceiling times the run, not the queue.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

./scripts/run-with-mise.sh node ./scripts/run-with-timeout.mjs 900 perf-report -- \
  ./scripts/run-with-mise.sh yarn vitest run \
  --config vitest.perf.config.ts \
  --testTimeout=600000 \
  --hookTimeout=600000 \
  "$@"
