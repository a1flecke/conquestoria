#!/usr/bin/env bash
# #1005 — the heavyweight local-only AI campaign suite.
#
# Four deterministic campaigns of 250-500 turns (#2313) across every challenge tier, every AI
# personality, small/medium/large maps, solo + hot seat, early + late-era start.
# Minutes per scenario; NOT part of `yarn test`, `test:regular`, `test:intensive-simulations`,
# `verify:push`, the pre-push hooks, the production build, or CI. Run it
# explicitly before finishing a change that materially affects AI strategy,
# production, diplomacy, movement, pathfinding, combat decisions, economy,
# victory pursuit, turn orchestration, or a large simulation system
# (see .claude/rules/ai-simulation.md).
#
#   yarn test:ai-long                           # all four
#   yarn test:ai-long -- -t lh-explorer-small   # one scenario
#
# #2003: this script takes no lock and no slot. Every campaign, a filtered run and the report are each admitted by the
# local scheduler (scripts/verification_policy.py): campaigns of two runs never play at once, because they would distort
# each other's timing (#1125), and none can take the capacity a push needs.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# `yarn test:ai-long -- -t <name>` forwards the literal `--` (Yarn does not
# consume it), and Vitest then treats everything after `--` as positional file
# filters, silently dropping the `-t` test-name filter so the WHOLE matrix runs
# instead of the named scenario. Drop one leading `--` so the documented
# targeted form actually filters (#1095's lh-explorer-small repro).
if [ "${1:-}" = '--' ]; then
  shift
fi

. "$ROOT/scripts/host-verification-lease.sh"

trap 'rm -f "${CAMPAIGN_FINISHED_FILE:-}"' EXIT
trap 'hvl_cancel_and_release INT 130' INT
trap 'hvl_cancel_and_release TERM 143' TERM

# #1125: this outer wrapper must stay LARGER than campaign-scenarios.ts's own SCENARIO_TIMEOUT_MS (the per-scenario
# Vitest timeout), or a legitimately slow scenario gets killed here first and the run vanishes without naming it. Its
# budget starts only after the scheduler admits the job, so waiting never eats into it.
# Follow-up to #1133 (see verify-before-push.sh's run_phase and
# .claude/rules/hooks-and-tooling.md's "verify-before-push.sh retries a STALL
# automatically" section for the full rationale): only exit 125 (STALL --
# zero CPU progress, a machine-checked claim from run-with-timeout.mjs's own
# watchdog) is safe to retry. A plain timeout (124) or a real failure fail
# immediately, unretried.
AI_LONG_HORIZON_STALL_MAX_RETRIES="${AI_LONG_HORIZON_STALL_MAX_RETRIES:-2}"
AI_LONG_HORIZON_STALL_RETRY_BACKOFF_SECONDS="${AI_LONG_HORIZON_STALL_RETRY_BACKOFF_SECONDS:-20}"

# #1934: a full run plays each campaign as a verification job of its own (run-campaign-games.mjs), up to
# AI_LONG_HORIZON_WORKERS at once and only as many as the scheduler admits. Use 1 for wall-clock measurements. The
# campaigns that passed are remembered for this run, so a retry after a stall replays only the others.
CAMPAIGN_FINISHED_FILE="$(mktemp)"
export CAMPAIGN_FINISHED_FILE

# A run with arguments (`-t <seed>`, a file) is one Vitest job, as before.
play_campaigns() {
  if [ "$#" -eq 0 ]; then
    hvl_run_registering_job ./scripts/run-with-mise.sh node ./scripts/run-campaign-games.mjs
    return
  fi
  hvl_run_registering_job ./scripts/run-with-mise.sh node ./scripts/run-with-timeout.mjs 8400 ai-long-horizon -- \
    ./scripts/run-with-mise.sh yarn vitest run \
    --config vitest.long-horizon.config.ts \
    --testTimeout=1800000 \
    --hookTimeout=1800000 \
    "$@"
}

# #2313: after a whole run, check what no single campaign can and print how the AI played, from the artifacts the
# campaigns just wrote. A filtered run plays only part of the suite and skips it.
report_suite() {
  CAMPAIGN_REPORT_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run \
    --config vitest.long-horizon.config.ts --disableConsoleIntercept simulation/long-horizon/campaign-suite-report.test.ts
}

attempt=0
while :; do
  attempt=$((attempt + 1))
  set +e
  play_campaigns "$@"
  matrix_status=$?
  if [ "$matrix_status" -eq 0 ] && [ "$#" -eq 0 ]; then
    report_suite
    matrix_status=$?
  fi
  set -e

  [ "$matrix_status" -eq 0 ] && exit 0
  if [ "$matrix_status" -ne 125 ] || [ "$attempt" -gt "$AI_LONG_HORIZON_STALL_MAX_RETRIES" ]; then
    exit "$matrix_status"
  fi
  echo "run-ai-long-horizon: stalled (attempt $attempt/$((AI_LONG_HORIZON_STALL_MAX_RETRIES + 1))) -- host contention, not a code problem. Backing off ${AI_LONG_HORIZON_STALL_RETRY_BACKOFF_SECONDS}s before retrying." >&2
  sleep "$AI_LONG_HORIZON_STALL_RETRY_BACKOFF_SECONDS"
done
