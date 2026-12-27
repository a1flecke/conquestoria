#!/usr/bin/env bash
# Functional tests for the process-group timeout runner.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
. "$ROOT/tests/hooks/lib/process-running.sh" || exit 1
RUNNER="$ROOT/scripts/run-with-timeout.mjs"

[ -f "$RUNNER" ] || {
  echo "timeout runner is missing"
  exit 1
}

run_node() {
  if command -v node >/dev/null 2>&1; then
    node "$@"
  else
    "$ROOT/scripts/run-with-mise.sh" node "$@"
  fi
}

run_node "$RUNNER" 2 success -- sh -c 'exit 0'

# A caller deadline can expire in admission before the execution clock starts.
status=0
HVL_RUNAWAY_DEADLINE_EPOCH=1 run_node "$RUNNER" 2 expired -- sh -c 'exit 99' || status=$?
[ "$status" -eq 124 ] || { echo "expired deadline started work ($status)"; exit 1; }
HVL_RUNAWAY_DEADLINE_EPOCH=9999999999 run_node "$RUNNER" 2 future -- sh -c 'test -z "$HVL_RUNAWAY_DEADLINE_EPOCH"'

set +e
run_node "$RUNNER" 2 failure -- sh -c 'exit 7'
failure_status=$?
set -e
[ "$failure_status" -eq 7 ] || {
  echo "timeout runner changed child failure status: $failure_status"
  exit 1
}

# The child writes its pid, and touches `finished` only if it reaches its natural end. A runner that waited for it
# instead of ending it at the deadline returns with `finished` present; one that ended it leaves no live child. This
# says nothing about seconds, so a loaded host cannot fail it (it used to time the run against 4 wall-clock seconds).
sleeper_dir="$(mktemp -d)"
trap 'rm -rf "$sleeper_dir"' EXIT
set +e
timeout_output="$(run_node "$RUNNER" 1 sleeper -- sh -c "echo \$\$ > '$sleeper_dir/pid'; sleep 30; touch '$sleeper_dir/finished'" 2>&1)"
timeout_status=$?
set -e

[ "$timeout_status" -eq 124 ] || {
  echo "timed out child returned $timeout_status instead of 124"
  exit 1
}
[ ! -e "$sleeper_dir/finished" ] || {
  echo "the timeout runner waited for the child to finish instead of ending it at its deadline"
  exit 1
}
sleeper_pid="$(cat "$sleeper_dir/pid" 2>/dev/null || true)"
[ -n "$sleeper_pid" ] || {
  echo "the timed-out child never recorded its pid"
  exit 1
}
! process_running "$sleeper_pid" || {
  echo "the timed-out child ($sleeper_pid) is still running after the runner returned"
  exit 1
}
printf '%s' "$timeout_output" | grep -Fq 'sleeper timed out after 1s' || {
  echo "timeout output did not identify the phase and deadline"
  exit 1
}

# Stall watchdog: a process producing zero CPU progress must be killed by the
# stall path (distinct exit code 125, distinct message) before the absolute
# ceiling, once the tight boot/stall grace windows below elapse. The ceiling
# ends it with 124, so the exit code alone says which path fired (this used to
# also require under 10 wall-clock seconds, which a loaded host could exceed).
set +e
stall_output="$(
  STALL_BOOT_GRACE_SECONDS=1 STALL_GRACE_SECONDS=1 STALL_CHECK_INTERVAL_SECONDS=1 \
    run_node "$RUNNER" 30 stall-sleeper -- sh -c 'sleep 30' 2>&1
)"
stall_status=$?
set -e

[ "$stall_status" -eq 125 ] || {
  echo "stalled child returned $stall_status instead of 125 (124 is the 30s ceiling: the stall path never fired)"
  exit 1
}
printf '%s' "$stall_output" | grep -Fq 'STALL: stall-sleeper produced zero CPU progress' || {
  echo "stall output did not identify the phase as a stall"
  exit 1
}

# False-positive guard: a process that is genuinely burning CPU the whole time
# must NOT be killed by the stall watchdog, even with the same tight grace
# windows -- only a true zero-progress stall may trigger it.
#
# #1166: the windows here span several `ps` TIME ticks. TIME has 1-second
# resolution, so with 1s boot/grace windows a genuinely busy spinner that got
# less than a full CPU-second in one window -- normal on a loaded host, e.g.
# right after a full Vitest run inside `yarn verify:pr` -- read as "zero
# progress" and was killed (observed twice in a row on a 4-core container).
# That is exactly host contention misreported as a failure. The stall case
# above keeps its 1s windows: it must still fire fast.
set +e
STALL_BOOT_GRACE_SECONDS=3 STALL_GRACE_SECONDS=4 STALL_CHECK_INTERVAL_SECONDS=1 \
  run_node "$RUNNER" 20 busy-spinner -- \
  node -e 'const end = Date.now() + 9000; while (Date.now() < end) { /* spin */ }'
busy_status=$?
set -e
[ "$busy_status" -eq 0 ] || {
  echo "a genuinely CPU-busy child was wrongly treated as stalled (exit $busy_status)"
  exit 1
}

# #1166: a RECYCLING worker pool is progress, not a stall. Vitest forks a fresh
# worker per test file; one heavy worker exiting used to take its CPU time out of
# a live-only sum, so the following light workers never beat that peak and a
# genuinely running suite was killed as a STALL (3/3 on the real push gate). The
# fixture: one heavy worker (~3s CPU), then a stream of short-lived light ones.
set +e
recycle_output="$(
  STALL_BOOT_GRACE_SECONDS=1 STALL_GRACE_SECONDS=3 STALL_CHECK_INTERVAL_SECONDS=1 \
    run_node "$RUNNER" 60 recycling-pool -- sh -c '
      node -e "const e = Date.now() + 3000; while (Date.now() < e) {}"
      i=0
      while [ "$i" -lt 12 ]; do
        node -e "const e = Date.now() + 200; while (Date.now() < e) {}"
        sleep 0.3
        i=$((i + 1))
      done' 2>&1
)"
recycle_status=$?
set -e
[ "$recycle_status" -eq 0 ] || {
  echo "a recycling worker pool was wrongly treated as stalled (exit $recycle_status): $recycle_output"
  exit 1
}

# Disable switch: STALL_WATCHDOG_DISABLE=1 must suppress the stall path even
# when the grace windows would otherwise fire, falling back to the absolute
# ceiling only.
started="$(date +%s)"
set +e
disabled_output="$(
  STALL_WATCHDOG_DISABLE=1 STALL_BOOT_GRACE_SECONDS=1 STALL_GRACE_SECONDS=1 STALL_CHECK_INTERVAL_SECONDS=1 \
    run_node "$RUNNER" 2 disabled-sleeper -- sh -c 'sleep 10' 2>&1
)"
disabled_status=$?
set -e
elapsed="$(( $(date +%s) - started ))"  # wall-clock-ok: a lower bound below; host load only lengthens it
[ "$disabled_status" -eq 124 ] || {
  echo "STALL_WATCHDOG_DISABLE=1 did not fall back to the plain ceiling (exit $disabled_status)"
  exit 1
}
printf '%s' "$disabled_output" | grep -Fq 'STALL:' && {
  echo "STALL_WATCHDOG_DISABLE=1 still emitted a stall message"
  exit 1
}
[ "$elapsed" -ge 2 ] || {
  echo "disabled-watchdog child was terminated before its own 2s ceiling: ${elapsed}s"
  exit 1
}
