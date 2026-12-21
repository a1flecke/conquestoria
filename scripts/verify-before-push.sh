#!/bin/sh

set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
RUN="$REPO_ROOT/scripts/run-with-mise.sh"
TIMEOUT_RUNNER="$REPO_ROOT/scripts/run-with-timeout.mjs"
# shellcheck source=./host-verification-lease.sh
. "$REPO_ROOT/scripts/host-verification-lease.sh"
USE_MISE=1
TEST_SCOPE=full

while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-mise)
      USE_MISE=0
      shift
      ;;
    --regular)
      TEST_SCOPE=regular
      shift
      ;;
    *)
      echo "Usage: verify-before-push.sh [--no-mise] [--regular]" >&2
      exit 2
      ;;
  esac
done

# --regular (#608) runs `yarn test:regular` instead of the full `yarn test`,
# skipping the heavy multi-city/era/seed simulation tests tracked in
# scripts/run-tests-by-local-tier.sh so the local push gate stays quick and
# doesn't add CPU pressure on top of whatever else is running on this
# machine. Only the local git pre-push hook and the Claude Code push-gate
# hook pass --regular. CI's `yarn verify:push` never does — it always runs the
# full suite as the required merge gate, on isolated hardware where
# contention isn't a factor.
case "$TEST_SCOPE" in
  regular) TEST_YARN_SCRIPT=test:regular; export CONQUESTORIA_PUBLICATION=1 ;;
  *) TEST_YARN_SCRIPT=test ;;
esac

# #1166: these two are RUNAWAY ceilings, not latency targets. A hang is the stall watchdog's job
# (run-with-timeout.mjs exits 125 after zero CPU progress and is retried below); an absolute ceiling only has
# to bound a process that keeps burning CPU forever. The real-host benchmark (docs/verification-scheduler-
# benchmark.md) measured the regular suite taking 297s alone and 386-409s at the scheduler's permitted
# 3-heavy-jobs ceiling, but 599s -- killed by the former fixed 600s limit with exit 124 while making CPU
# progress -- when an unscheduled extra heavyweight job pushed the host to load ~9. Failing a healthy, slow
# push for that is a correctness failure caused by contention, which #1166 set out to eliminate (verify:pr
# already split latency SLO from runaway). 2x the old values keeps a bounded runaway guard with headroom.
# Back to 1200s (#2110): after #2113 and #2121 a hook-touching change ran the regular selection in 606s at load ~10
# (Vitest 269s, hook suite 320s); the 2400s stopgap (#2107) is gone.
TEST_TIMEOUT_SECONDS="${VERIFY_TEST_TIMEOUT_SECONDS:-1200}"
BUILD_TIMEOUT_SECONDS="${VERIFY_BUILD_TIMEOUT_SECONDS:-600}"

# Follow-up to #1133: run-with-timeout.mjs's stall watchdog already proves,
# by direct CPU-progress measurement rather than a guess, that a STALL (exit
# 125) is host contention, not a code problem -- its own message already
# says "safe to retry immediately." Before this, that only meant a human (or
# an agent) had to notice the "STALL:" line in the log and re-run the push
# by hand. run_phase now does that retry itself, bounded and backed off, so
# every caller (the real .githooks/pre-push hook, the Claude Code push-gate
# hook, and CI's --no-mise path alike -- this is agent-framework-agnostic by
# construction, same as the lease/budget mechanism it sits on) gets it for
# free.
VERIFY_STALL_MAX_RETRIES="${VERIFY_STALL_MAX_RETRIES:-2}"
VERIFY_STALL_RETRY_BACKOFF_SECONDS="${VERIFY_STALL_RETRY_BACKOFF_SECONDS:-20}"

# Optional absolute deadline (epoch seconds) from a caller that runs this gate under its own time limit: the Claude
# Code push-gate hook (require-green-before-push.sh). That limit fails OPEN -- a timed-out PreToolUse hook lets the
# command through unverified -- and the gate's own worst case (queue wait, then up to three STALL attempts of the test
# phase, then the build) is far longer than it. So the gate fails CLOSED first: each phase's ceiling is clamped to the
# time left, the capacity wait gives up at the deadline, and no attempt starts once it has passed.
# Consumed here and never passed on: the phases' own children (the hook tests run this script themselves) must not
# inherit a deadline that belongs to this invocation.
gate_deadline="${VERIFY_DEADLINE_EPOCH:-}"
unset VERIFY_DEADLINE_EPOCH
case "$gate_deadline" in
  *[!0-9]*) echo "verify-before-push: VERIFY_DEADLINE_EPOCH must be epoch seconds, got '$gate_deadline'." >&2; exit 2 ;;
esac

deadline_reached() {
  echo "verify-before-push: '$1' cannot start or finish before the caller's deadline; failing closed (not pushing unverified). The host is busy: see yarn verify:local:status, then retry." >&2
  exit 124
}

# Reserve the Python scheduler slot before arming either execution watchdog.
# The ticket covers the whole attempt, including both Vitest and hook shards.
run_admitted_attempt() {
  set -- node "$TIMEOUT_RUNNER" "$phase_timeout" "$label" -- "$@"
  if [ "$USE_MISE" -eq 1 ]; then
    set -- "$RUN" "$@"
  fi
  if [ -z "${CI:-}${VERIFICATION_PARENT_TICKET:-}" ]; then
    kind=heavy
    [ "$capacity_label" != - ] || kind=build
    set -- python3 -B "$REPO_ROOT/scripts/verification-supervisor.py" "$kind" "$@"
  fi
  VERIFICATION_PRIORITY=0 VERIFICATION_CALLER=pre-push VERIFICATION_WAIT_DEADLINE_EPOCH="$gate_deadline" \
    HVL_RUNAWAY_DEADLINE_EPOCH="$gate_deadline" hvl_run_registering_job "$@"
}

# run_phase <ceiling-seconds> <label> <capacity-label|-> <command...>
#
# A capacity label makes the phase take its host capacity slot HERE, before each attempt, rather than inside the timed
# child (run-test-suite.sh, which then nests under this slot). Waiting in the queue therefore never counts against the
# phase's runaway ceiling: before, a push queued behind `verify:pr` could be killed with 124 having only waited. The
# slot is released between attempts, so a STALL backoff never holds capacity.
run_phase() {
  timeout_seconds="$1"
  label="$2"
  capacity_label="$3"
  shift 3

  attempt=0
  while :; do
    attempt=$((attempt + 1))

    if [ "$capacity_label" != - ]; then
      # Consumed by each acquisition (see hvl_capacity_lane), so set per attempt and never exported to the phase.
      HVL_CAPACITY_LANE=foreground
      HVL_ALLOW_BG_OVERFLOW=1
      HVL_WAIT_DEADLINE_EPOCH="$gate_deadline"
      capacity_status=0
      hvl_acquire_budget_slot "$capacity_label" || capacity_status=$?
      # The acquisition replaces INT/TERM while it waits; put this gate's handlers back.
      trap 'hvl_cancel_and_release INT 130' INT
      trap 'hvl_cancel_and_release TERM 143' TERM
      [ "$capacity_status" -ne 75 ] || deadline_reached "$label"
      [ "$capacity_status" -eq 0 ] || exit "$capacity_status"
    fi

    phase_timeout="$timeout_seconds"
    if [ -n "$gate_deadline" ]; then
      # An empty clock read (a signal interrupted it) fails closed: no time left.
      now_epoch="$(date +%s)"
      remaining=$(( gate_deadline - ${now_epoch:-$gate_deadline} ))
      [ "$remaining" -gt 0 ] || deadline_reached "$label"
      [ "$remaining" -ge "$phase_timeout" ] || phase_timeout="$remaining"
    fi

    # #1133 items B/E: run via the shared job-registering helper (see
    # host-verification-lease.sh) instead of directly in the foreground, so
    # this phase's pid is registered into the held lease metadata for the
    # duration of the INT/TERM traps installed below.
    #
    # set +e around this one call, restoring the caller's own errexit
    # afterward -- the exact pattern hvl_run_registering_job itself already
    # uses internally (see its own doc comment) and for the identical
    # reason: under `set -e`, a non-zero return here would abort the script
    # before the retry decision below ever runs.
    case "$-" in
      *e*) run_phase_errexit_was_set=1 ;;
      *) run_phase_errexit_was_set=0 ;;
    esac
    set +e
    run_admitted_attempt "$@"
    run_phase_status=$?
    [ "$run_phase_errexit_was_set" -eq 0 ] || set -e
    [ "$capacity_label" = - ] || hvl_release_budget_slot

    [ "$run_phase_status" -eq 0 ] && return 0

    # Only exit 125 (STALL) is safe to retry -- a machine-checked claim of
    # zero CPU progress, not a guess. A plain timeout (124: the work is
    # genuinely slow, not stalled) or any other non-zero (a real test/build
    # failure) must fail immediately: retrying either wastes time, and
    # retrying a real failure risks hiding a flake as "fixed" instead of
    # reporting it.
    if [ "$run_phase_status" -ne 125 ] || [ "$attempt" -gt "$VERIFY_STALL_MAX_RETRIES" ]; then
      return "$run_phase_status"
    fi

    echo "verify-before-push: '$label' stalled (attempt $attempt/$((VERIFY_STALL_MAX_RETRIES + 1))) -- host contention, not a code problem. Backing off ${VERIFY_STALL_RETRY_BACKOFF_SECONDS}s before retrying." >&2
    if [ -n "$gate_deadline" ]; then
      now_epoch="$(date +%s)"
      remaining=$(( gate_deadline - ${now_epoch:-$gate_deadline} ))
      [ "$remaining" -gt "$VERIFY_STALL_RETRY_BACKOFF_SECONDS" ] || deadline_reached "$label"
    fi
    sleep "$VERIFY_STALL_RETRY_BACKOFF_SECONDS"
  done
}

# This is the local, heavyweight test+build verification gate (#892). Since
# #1166 it takes no publication lease: its test phase holds one foreground
# capacity slot (see run_phase), so overlapping heavyweight runs from other
# linked worktrees on this machine wait for host capacity instead of
# oversubscribing the Vitest worker pools. In CI (yarn verify:push --no-mise,
# always with CI=true) the acquisition is a no-op.
#
# #1166 proof reuse: the local --regular gate first asks whether `yarn
# verify:pr` already proved a STRONGER verification (build + full suite) for
# exactly this clean HEAD. If so, re-running the regular subset and the build
# would redo work that just passed, and compete for host capacity to do it.
# read-verification-proof.sh never starts a job; any mismatch (different
# HEAD, dirty tree, failed run, unknown format) falls through to the real
# verification below. CI (`verify:push`, --no-mise, full scope) never reuses a
# proof. VERIFY_REUSE_PROOF=0 opts out.
if [ "$TEST_SCOPE" = regular ] && [ "$USE_MISE" -eq 1 ] && [ -z "${CI:-}" ] \
  && [ "${VERIFY_REUSE_PROOF:-1}" != 0 ]; then
  if proof_summary="$(sh "$REPO_ROOT/scripts/read-verification-proof.sh" build test:regular 2>/dev/null)"; then
    proof_head="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || true)"
    if printf '%s\n' "$proof_summary" | grep -Fq 'by verify:pr evidence'; then
      echo "Pre-push verification: reusing verify:pr proof (build + full suite) for $proof_head; skipping the redundant regular suite and build."
    else
      echo "Pre-push verification: reusing clean-HEAD composable proof (build + full suite) for $proof_head; skipping the redundant regular suite and build."
    fi
    if [ -z "${HOST_VERIFICATION_LEASE_ROOT:-}" ] && [ -f "$REPO_ROOT/scripts/verification_budget.py" ]; then
      python3 -B "$REPO_ROOT/scripts/verification_budget.py" --proof-reused pre-push regular "$proof_head" 2>/dev/null || true
    fi
    exit 0
  fi
  echo "Pre-push verification: no reusable proof for this state; running the regular gate."
fi

# Publication verification prefers the reserved FOREGROUND capacity lane and
# allows 1-way overflow into an idle BACKGROUND slot when foreground is already
# occupied and no background job is queued (total host concurrency stays capped
# at 1 FG + 2 BG = 3). Unlike the old single-slot global mutex, independent
# worktrees pushing different branches can now run up to 3-way in parallel
# instead of serializing behind one slot while background capacity sits idle.
# The test phase takes that slot itself (run_phase's capacity label); the build
# is not capacity-gated.
HVL_SKIPPED=1
trap hvl_release_budget_slot EXIT
trap 'hvl_cancel_and_release INT 130' INT
trap 'hvl_cancel_and_release TERM 143' TERM

echo "Running pre-push verification: tests"
if [ "$USE_MISE" -eq 1 ]; then
  run_phase "$TEST_TIMEOUT_SECONDS" "test suite" "pre-push:$TEST_SCOPE" "$RUN" yarn "$TEST_YARN_SCRIPT"
else
  run_phase "$TEST_TIMEOUT_SECONDS" "test suite" "pre-push:$TEST_SCOPE" yarn "$TEST_YARN_SCRIPT"
fi
hvl_release_budget_slot
trap - EXIT

echo "Running pre-push verification: build"
if [ "$USE_MISE" -eq 1 ]; then
  run_phase "$BUILD_TIMEOUT_SECONDS" "production build" - "$RUN" yarn build
else
  run_phase "$BUILD_TIMEOUT_SECONDS" "production build" - yarn build
fi
