#!/bin/sh
# Canonical implementation for package test scripts. Keeping the composition
# here means focused Vitest filters reach Vitest instead of being appended to a
# later `&&` command by the package-manager shell.

set -eu

script_dir="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=./host-verification-lease.sh
. "$script_dir/host-verification-lease.sh"

# Preserve mutex -> capacity ordering. The host budget covers each executing
# phase, including shells that Yarn invokes directly inside verify:pr.
run_phase_owned() {
  if [ -z "${CI:-}${VERIFICATION_PARENT_TICKET:-}" ] && [ -f "$script_dir/verification-supervisor.py" ]; then
    # Only the top-level local heavy reservation can run concurrent hook shards.
    if [ "$1" = bash ] && [ "${2:-}" = tests/hooks/run.sh ]; then
      set -- "$@" --local-shards
    fi
    python3 -B "$script_dir/verification-supervisor.py" heavy "$@"
  else
    "$@"
  fi
}

record_failure_kind() {
  [ -n "${DURABLE_FAILURE_KIND_FILE:-}" ] || return 0
  printf '%s\n' "$1" > "$DURABLE_FAILURE_KIND_FILE"
}

# Distinguish a real product-test failure (Vitest collected and reported
# failing assertions) from a runner/pool-infrastructure failure (Vitest's
# own worker pool never got that far -- see #892: "Timeout waiting for
# worker to respond" observed under host contention, misclassified as a
# product regression because nothing previously inspected the log).
#
# A non-zero exit alone is never enough signal (`if exit != 0 =>
# infrastructure` would hide real product failures), so this greps the
# captured output for narrow, stable markers instead of guessing from the
# exit code:
#   - Vitest's own reporter prints "Failed Tests <N>" only when it actually
#     collected N failing assertions -- this is the positive signal that
#     real product-test failures are present.
#   - Vitest 4's custom worker-pool runner tags its own internal errors
#     with a stable "[vitest-pool-runner]:" prefix (verified against the
#     installed vitest@4.1.9 package, chunks/cli-api.*.js); "Worker exited
#     unexpectedly" and Node's own out-of-memory crash banner are two more
#     recognizable pool/process-startup failure shapes.
# If both are present, real product failures still win (a runner issue
# happening alongside genuine failures must not hide them).
classify_vitest_log() {
  log_path="$1"
  if grep -Eq 'Failed Tests [0-9]+' "$log_path"; then
    printf 'product-test\n'
    return
  fi
  if grep -Fq '[vitest-pool-runner]:' "$log_path" \
    || grep -Fq 'Worker exited unexpectedly' "$log_path" \
    || grep -Fq 'FATAL ERROR' "$log_path"; then
    printf 'runner-infrastructure\n'
    return
  fi
  printf 'product-test\n'
}

mode="${1:-}"
if [ "$#" -gt 0 ]; then
  shift
fi

# Retain clean results across commits for CI comparisons. Never read these as proofs.
history_head() {
  [ -z "$(git status --porcelain --untracked-files=all || echo unknown)" ] &&
    git rev-parse HEAD
}
history_pass() {
  [ -n "${VERIFICATION_HISTORY_HEAD:-}" ] || return 0
  [ "$(history_head)" = "$VERIFICATION_HISTORY_HEAD" ] || return 0
  python3 -B "$script_dir/verification_budget.py" --passed ||
    echo 'Could not save verification timing history' >&2
}
unset VERIFICATION_HISTORY_HEAD VERIFICATION_HISTORY_SUITE
# Private lease roots include hook fixtures with fake Yarn. Never count those passes.
if [ -z "${CI:-}${HOST_VERIFICATION_LEASE_ROOT:-}${VERIFICATION_PARENT_TICKET:-}" ] &&
    [ "$#" -eq 0 ] && [ -f "$script_dir/verification_budget.py" ]; then
  VERIFICATION_HISTORY_HEAD="$(history_head || true)"
  VERIFICATION_HISTORY_SUITE="$mode"
  export VERIFICATION_HISTORY_HEAD VERIFICATION_HISTORY_SUITE
fi

case "$mode" in
  full)
    # #1133 items H/J: every heavy Vitest invocation now competes for the
    # same host-wide resource budget (see hvl_acquire_budget_slot),
    # regardless of which command/worktree/agent started it -- this used to
    # be the one completely ungated path (plain `yarn test`), even though
    # the durable/push-verification and AI-long-horizon classes already had
    # their own (separate, single-slot) mutexes.
    hvl_acquire_budget_slot full
    trap 'hvl_release_budget_slot; rm -f "${vitest_log:-}" "${vitest_exit_file:-}"' EXIT
    vitest_log="$(mktemp)"
    vitest_exit_file="$(mktemp)"
    # `set -e` must be off across this pipeline: it runs in a subshell as a
    # non-last pipeline stage, and with errexit on, `yarn vitest run`
    # failing would abort that subshell before it ever reaches the `echo
    # "$?"` line -- leaving vitest_exit_file empty and silently skipping
    # classification (and, worse, falling through to run the hook-test
    # step as if Vitest had passed).
    set +e
    { run_phase_owned yarn vitest run "$@"; echo "$?" > "$vitest_exit_file"; } 2>&1 | tee "$vitest_log"
    set -e
    vitest_status="$(cat "$vitest_exit_file")"
    case "$vitest_status" in
      ''|*[!0-9]*)
        echo "ERROR: could not determine the Vitest exit code (captured: '${vitest_status}')" >&2
        record_failure_kind runner-infrastructure
        exit 1
        ;;
    esac
    if [ "$vitest_status" -ne 0 ]; then
      record_failure_kind "$(classify_vitest_log "$vitest_log")"
      exit 1
    fi
    if ! run_phase_owned bash tests/hooks/run.sh; then
      record_failure_kind hook-test
      exit 1
    fi
    history_pass
    ;;
  regular)
    # #1133 items H/J: same shared budget as "full" above. This mode used to
    # `exec` its final step, but an `exec`'d program replaces this process
    # image entirely -- the EXIT trap that releases the budget slot would
    # never run. Uses a plain call plus explicit `exit "$?"` instead, which
    # is externally identical (same exit code, same stdout/stderr) but lets
    # the trap fire.
    hvl_acquire_budget_slot regular
    trap hvl_release_budget_slot EXIT
    publication="${CONQUESTORIA_PUBLICATION:-}"
    unset CONQUESTORIA_PUBLICATION
    if [ "$publication" = 1 ] && [ -z "${CI:-}" ] && [ "$#" -eq 0 ] &&
        selection="$(node scripts/edit-check.mjs --publication-list)" && [ -n "$selection" ]; then
      # The selector accepts only root-relative paths without whitespace or glob characters.
      export VERIFICATION_HISTORY_SUITE=publication-subset
      # shellcheck disable=SC2086
      run_phase_owned yarn vitest run $selection
    else
      run_phase_owned sh scripts/run-tests-by-local-tier.sh regular "$@"
    fi
    # #2110: the hook suite only when the change set requires it (scripts/hook-tests-required.sh decides from the
    # verification-impact contract and fails safe); CI's hooks job runs all of it on every pull request.
    if sh scripts/hook-tests-required.sh; then
      run_phase_owned bash tests/hooks/run.sh
      history_pass
      exit 0
    fi
    echo "Hook tests skipped: this change set does not require them (verify:impact); CI's hooks job runs them. VERIFY_HOOK_TESTS=always runs them here."
    history_pass
    exit 0
    ;;
  intensive-simulations)
    hvl_acquire_budget_slot intensive-simulations
    trap hvl_release_budget_slot EXIT
    run_phase_owned sh scripts/run-tests-by-local-tier.sh intensive-simulations "$@"
    history_pass
    exit 0
    ;;
  *)
    echo 'Usage: run-test-suite.sh full|regular|intensive-simulations [-- vitest arguments]' >&2
    exit 2
    ;;
esac
