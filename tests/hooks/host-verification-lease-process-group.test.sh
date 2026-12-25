#!/usr/bin/env bash
# #1133 item E. Cancelling a run reaches its whole process tree, not just the immediate child: signalling only that one
# pid orphaned grandchildren, which kept running. hvl_run_registering_job records the job's pid as soon as it is known
# and hvl_cancel_and_release walks the live process table from it (hvl_job_tree_pids).
#
# An earlier version used `set -m` and one `kill -SIGNAL -$pgid`; that took down an entire CI runner. The walk never
# signals a pid it did not reach by parent/child descent from a pid the library itself recorded.

set -eu
unset CI || true

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$ROOT/scripts/host-verification-lease.sh"
RUNNER="$ROOT/scripts/run-with-capacity-slot.sh"

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
export HOST_VERIFICATION_LEASE_ROOT="$tmpdir/scope/root"
# The runs below are already admitted: this test is about cancelling a run, not about the queue.
export VERIFICATION_PARENT_TICKET=fixture

# wait_for_job_pid <file>: the pid hvl_run_registering_job records for the job (DURABLE_JOB_PID_FILE).
wait_for_job_pid() {
  attempts=0
  while [ ! -s "$1" ]; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 100 ]; then
      echo "the run never recorded its job's pid" >&2
      return 1
    fi
    sleep 0.1
  done
  cat "$1"
}

# job_tree_pids <root-pid> -- shells out to the same tree-walk the library
# itself uses, so this test verifies real behavior rather than reimplementing
# (and potentially diverging from) the walk's own logic.
job_tree_pids() {
  ( . "$LIB"; hvl_job_tree_pids "$1" )
}

# live_count_after_reap <pid...> -- how many of the given pids are still alive
# once they have had up to 5s to exit. The signals are already delivered by
# the time this runs; a fixed 0.3s wait before counting failed 4/4 on a
# 4-core cloud container simply because TERM delivery/reaping across the
# nested sh -> sh -> sleep tree took longer than 300ms there, not because
# anything survived. Polling keeps the assertion ("nothing survives
# cancellation") while removing the wall-clock race.
live_count_after_reap() {
  reap_attempts=0
  while :; do
    reap_live=0
    for p in "$@"; do
      kill -0 "$p" 2>/dev/null && reap_live=$((reap_live + 1))
    done
    [ "$reap_live" -eq 0 ] && break
    reap_attempts=$((reap_attempts + 1))
    [ "$reap_attempts" -lt 50 ] || break
    sleep 0.1
  done
  printf '%s\n' "$reap_live"
}

# --- 1. the registered job_pid is real, and its descendant tree includes
#        the nested grandchild -------------------------------------------

holder_log="$tmpdir/holder1.log"
(
  DURABLE_JOB_PID_FILE="$tmpdir/job-pid-1" \
    exec sh "$RUNNER" nested-holder -- sh -c 'sh -c "sleep 20" & wait'
) > "$holder_log" 2>&1 &
holder_pid=$!
job_pid="$(wait_for_job_pid "$tmpdir/job-pid-1")"

case "$job_pid" in
  ''|*[!0-9]*)
    echo "job_pid was not a plain integer: '$job_pid'" >&2
    exit 1
    ;;
esac
kill -0 "$job_pid" 2>/dev/null || {
  echo "registered job_pid $job_pid is not a live process" >&2
  exit 1
}
attempts=0
until tree_members="$(job_tree_pids "$job_pid")" && for p in $tree_members; do ps -o comm= -p "$p" 2>/dev/null; done | grep -q sleep; do
  attempts=$((attempts + 1))
  [ "$attempts" -lt 50 ] || break
  sleep 0.1
done
printf '%s' "$tree_members" | grep -q "$job_pid" || {
  echo "the job tree did not even include its own root pid: $tree_members" >&2
  exit 1
}
descendant_comms="$(for p in $tree_members; do ps -o comm= -p "$p" 2>/dev/null; done)"
printf '%s\n' "$descendant_comms" | grep -q 'sleep' || {
  echo "the nested grandchild sleep process was not reachable from job_pid $job_pid's tree: $descendant_comms" >&2
  exit 1
}

kill -TERM "$holder_pid" 2>/dev/null || true
wait "$holder_pid" 2>/dev/null || true
[ "$(live_count_after_reap $tree_members)" -eq 0 ] || {
  echo "cancelling the wrapper left members of the registered job's tree alive" >&2
  exit 1
}

# --- 2. cancelling the wrapper reaps the WHOLE nested tree, not just the
#        immediate child ---------------------------------------------------

marker_dir="$tmpdir/tree-marker"
mkdir -p "$marker_dir"
holder_log="$tmpdir/holder2.log"
(
  DURABLE_JOB_PID_FILE="$tmpdir/job-pid-2" \
    exec sh "$RUNNER" tree-holder -- \
    sh -c "touch '$marker_dir/parent-started'; sh -c \"touch '$marker_dir/child-started'; sleep 20\" & wait"
) > "$holder_log" 2>&1 &
holder_pid=$!
job_pid="$(wait_for_job_pid "$tmpdir/job-pid-2")"

attempts=0
while [ ! -f "$marker_dir/child-started" ]; do
  attempts=$((attempts + 1))
  [ "$attempts" -lt 50 ] || { echo "nested child never started" >&2; exit 1; }
  sleep 0.1
done

before_members="$(job_tree_pids "$job_pid")"
before_count=0
for p in $before_members; do
  kill -0 "$p" 2>/dev/null && before_count=$((before_count + 1))
done
[ "$before_count" -ge 2 ] || {
  echo "expected at least 2 live members (parent shell + nested sleep) in job_pid $job_pid's tree before cancellation, saw $before_count" >&2
  exit 1
}

kill -TERM "$holder_pid" 2>/dev/null || true
wait "$holder_pid" 2>/dev/null || true

after_count="$(live_count_after_reap $before_members)"
[ "$after_count" -eq 0 ] || {
  echo "cancellation left $after_count process(es) alive from job_pid $job_pid's tree" >&2
  exit 1
}

echo "all host-verification-lease process-group scenarios passed"
