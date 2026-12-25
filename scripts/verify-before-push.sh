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
# to bound a process that keeps burning CPU forever. A benchmark on the real host (#1166)
# measured the regular suite taking 297s alone and 386-409s at the scheduler's permitted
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
# construction) gets it for
# free.
VERIFY_STALL_MAX_RETRIES="${VERIFY_STALL_MAX_RETRIES:-2}"
VERIFY_STALL_RETRY_BACKOFF_SECONDS="${VERIFY_STALL_RETRY_BACKOFF_SECONDS:-20}"

# Optional absolute deadline (epoch seconds) from a caller that runs this gate under its own time limit: the Claude
# Code push-gate hook (require-green-before-push.sh). That limit fails OPEN -- a timed-out PreToolUse hook lets the
# command through unverified -- and the gate's own worst case (queue wait, then up to three STALL attempts of the test
# phase, then the build) is far longer than it. So the gate fails CLOSED first: each phase's ceiling is clamped to the
# time left, the scheduler wait gives up at the deadline, and no attempt starts once it has passed.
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
    set -- python3 -B "$REPO_ROOT/scripts/verification-supervisor.py" "$job_kind" "$@"
  fi
  VERIFICATION_PRIORITY=0 VERIFICATION_CALLER=pre-push VERIFICATION_WAIT_DEADLINE_EPOCH="$gate_deadline" \
    HVL_RUNAWAY_DEADLINE_EPOCH="$gate_deadline" hvl_run_registering_job "$@"
}

# run_phase <ceiling-seconds> <label> <heavy|build> <command...>
#
# Each attempt is one scheduler job of the given kind, admitted before its runaway ceiling starts, so waiting in the
# queue never counts against the ceiling. A STALL backoff holds no capacity.
run_phase() {
  timeout_seconds="$1"
  label="$2"
  job_kind="$3"
  shift 3

  attempt=0
  while :; do
    attempt=$((attempt + 1))

    phase_timeout="$timeout_seconds"
    if [ -n "$gate_deadline" ]; then
      # An empty clock read (a signal interrupted it) fails closed: no time left.
      now_epoch="$(date +%s)"
      remaining=$(( gate_deadline - ${now_epoch:-$gate_deadline} ))
      [ "$remaining" -gt 0 ] || deadline_reached "$label"
      [ "$remaining" -ge "$phase_timeout" ] || phase_timeout="$remaining"
    fi

    # Run through the job-registering helper, so the INT/TERM traps below reach the whole job tree.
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

# This is the local, heavyweight test+build verification gate (#892). Its phases are publication jobs of the local
# scheduler (priority 0), so pushes from several worktrees share the host's heavy slots. In CI (yarn verify:push
# --no-mise, always with CI=true) nothing is queued.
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

trap 'hvl_cancel_and_release INT 130' INT
trap 'hvl_cancel_and_release TERM 143' TERM

echo "Running pre-push verification: tests"
if [ "$USE_MISE" -eq 1 ]; then
  run_phase "$TEST_TIMEOUT_SECONDS" "test suite" heavy "$RUN" yarn "$TEST_YARN_SCRIPT"
else
  run_phase "$TEST_TIMEOUT_SECONDS" "test suite" heavy yarn "$TEST_YARN_SCRIPT"
fi

echo "Running pre-push verification: build"
if [ "$USE_MISE" -eq 1 ]; then
  run_phase "$BUILD_TIMEOUT_SECONDS" "production build" build "$RUN" yarn build
else
  run_phase "$BUILD_TIMEOUT_SECONDS" "production build" build yarn build
fi
