#!/usr/bin/env bash
# Run every *.test.sh under tests/hooks/ and aggregate results.
#
# HOOK_TEST_SHARD=<i>/<n> runs only shard i of n (the hooks CI job's matrix; lib/hook-test-shards.sh splits by
# time-budgets.txt), and runs `yarn test:lint-src` only in shard 1. Unset, it runs everything.
#
# Each test runs hermetically (lib/hermetic-env.sh) and is timed. A test fails, besides its own verdict, when:
# - on CI, it took more than twice its budget in time-budgets.txt plus 10 seconds, with more time allowed while the
#   machine itself was slow (lib/machine-speed.sh; hook-test-budgets.test.sh keeps every test budgeted and each shard's
#   budgets inside the job's limit);
# - a process it started was still running a few seconds after it finished (lib/leftover-processes.sh, #2085). The
#   runner names and stops exactly those pids;
# - it read the `git status` of the live worktree (lib/live-tree-bin/git), which a test running beside it may be
#   changing: a comparison of two such readings fails for nothing the test did.
set -u
HOOKS_DIR="$(cd "$(dirname "$0")" && pwd)"
# The suite supervisor owns all children and their descendants. Use the CI
# partitioner and wait for every shard even if one fails. Only shard 1 lints.
if [ "${1:-}" = --local-shards ]; then
  [ -n "${VERIFICATION_PARENT_TICKET:-}" ] || { echo 'Local shards require supervision' >&2; exit 2; }
  count=2
  case "${2:-2}" in
    2|3|4) count="${2:-2}" ;;
  esac
  children=()
  for ((i=1; i<=count; i++)); do
    HOOK_TEST_SHARD="$i/$count" bash "$HOOKS_DIR/run.sh" &
    children+=("$!")
  done
  fail=0
  for child in "${children[@]}"; do
    wait "$child" || fail=1
  done
  exit "$fail"
fi
HOOK_TEST_LEASE_LIBRARY="$HOOKS_DIR/../../scripts/host-verification-lease.sh"
. "$HOOKS_DIR/lib/hermetic-env.sh"
. "$HOOKS_DIR/lib/hook-test-shards.sh"
. "$HOOKS_DIR/lib/leftover-processes.sh"
. "$HOOKS_DIR/lib/machine-speed.sh"
budgets="$HOOKS_DIR/time-budgets.txt"
# The seconds a test may run past twice its budget; hook-test-budgets.test.sh lowers it to prove the check fails.
slack="${HOOK_TEST_BUDGET_SLACK_SECONDS:-10}"
# How long a test's processes may take to exit after the test itself has (lib/leftover-processes.sh).
leftover_grace="${HOOK_TEST_LEFTOVER_GRACE_SECONDS:-5}"
shard="${HOOK_TEST_SHARD:-}"
# Neither is a test's business: a hook test that runs run.sh itself must not inherit them.
unset HOOK_TEST_BUDGET_SLACK_SECONDS HOOK_TEST_SHARD HOOK_TEST_LEFTOVER_GRACE_SECONDS

tests=""
for t in "$HOOKS_DIR"/*.test.sh; do
  [ -f "$t" ] && tests="$tests $(basename "$t")"
done
shard_index=1
if [ -n "$shard" ]; then
  shard_index="${shard%/*}"
  shard_count="${shard#*/}"
  case "$shard_index" in ''|*[!0-9]*) shard_count=0 ;; esac
  case "$shard_count" in ''|*[!0-9]*) shard_count=0 ;; esac
  if [ "$shard_count" -lt 1 ] || [ "$shard_index" -lt 1 ] || [ "$shard_index" -gt "$shard_count" ]; then
    echo "HOOK_TEST_SHARD must be <i>/<n> with 1 <= i <= n, got '$shard'" >&2
    exit 2
  fi
  # shellcheck disable=SC2086
  tests="$(hook_test_shards "$budgets" "$shard_count" $tests | awk -v i="$shard_index" '$1 == i { print $2 }' | LC_ALL=C sort)"
  echo "hook test shard $shard: $(printf '%s\n' "$tests" | grep -c .) tests"
fi

fail=0
timings=""
speed_before=0
[ -z "${CI:-}" ] || speed_before="$(hook_test_speed_sample)"
for name in $tests; do
  t="$HOOKS_DIR/$name"
  hook_tmp="$(mktemp -d)"
  live_tree_audit="$(hook_test_live_tree_audit_file "$hook_tmp")"
  started="$(date +%s)"
  marker="$hook_tmp/.hook-test-marker"
  : > "$marker"
  # The marker descriptor is open only in this subshell, so every process the test starts inherits it and run.sh does not.
  # Close it first: when run.sh itself runs inside a hook test, bash 3.2 silently keeps an inherited descriptor open
  # instead of reopening it, and the inner tests' processes would hold the outer marker.
  if (eval "exec $HOOK_TEST_MARKER_FD>&- $HOOK_TEST_MARKER_FD>>\"\$marker\""; hook_test_hermetic_env "$hook_tmp"; bash "$t"); then
    verdict=PASS
  else
    verdict=FAIL
  fi
  finished="$(date +%s)"
  leftovers="$(hook_test_leftover_pids "$marker" "$leftover_grace")"
  if [ -n "$leftovers" ]; then
    echo "$name: left processes running after it finished; a test must stop what it starts (lib/leftover-processes.sh):"
    # shellcheck disable=SC2086
    hook_test_stop_leftovers $leftovers
    verdict=FAIL
  fi
  elapsed=$(( ${finished:-0} - ${started:-0} ))  # wall-clock-ok: the budget report this runner exists to print
  if [ -s "$live_tree_audit" ]; then
    echo "$name: read the git status of the live worktree, which a test running beside it may be changing; run the script in a repository of the test's own (as verify-pr.test.sh does):"
    sort -u "$live_tree_audit" | sed 's/^/  /'
    verdict=FAIL
  fi
  budget="$(awk -v n="$name" '$2 == n { print $1; exit }' "$budgets" 2>/dev/null)"
  note="${elapsed}s"
  if [ -n "$budget" ]; then
    note="$note, budget ${budget}s"
  fi
  echo "$verdict $name ($note)"
  [ "$verdict" = PASS ] || fail=1
  rm -rf "$hook_tmp" "$live_tree_audit"
  if [ -n "${CI:-}" ]; then
    speed_after="$(hook_test_speed_sample)"
    [ -z "$budget" ] || timings="$timings$name $elapsed $budget ${speed_before:-0} ${speed_after:-0}
"
    speed_before="$speed_after"
  fi
done
if [ -n "$timings" ]; then
  echo "machine speed around each test (ms for the same small job): $(printf '%s' "$timings" | awk '{ printf "%s%s %s-%s", (NR > 1 ? ", " : ""), $1, $4, $5 }')"
  over_budget="$(printf '%s' "$timings" | hook_test_over_budget "$slack")"
  if [ -n "$over_budget" ]; then
    printf '%s\n' "$over_budget" | sed 's/^/FAIL /'
    fail=1
  fi
fi
if [ "$shard_index" = 1 ] && ! yarn test:lint-src; then
  fail=1
fi
exit "$fail"
