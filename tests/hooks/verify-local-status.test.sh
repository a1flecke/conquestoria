#!/usr/bin/env bash
# #1133 P2 / MR6. `yarn verify:local:status` gives an agent/human one durable view of this worktree's durable scopes, the
# host's active builds and orphans, and the scheduler's queue -- from recorded state, never from guesses about `ps`
# output, so a caller that lost its terminal/tool stream can recover without guessing or retrying.

set -eu
# On CI the status view does not track the host.
unset CI || true

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$ROOT/scripts/host-verification-lease.sh"
STATUS_SCRIPT="$ROOT/scripts/verify-local-status.sh"
# shellcheck source=../../scripts/host-verification-lease.sh
. "$LIB"

[ -x "$STATUS_SCRIPT" ] || {
  echo "verify-local-status.sh is missing or not executable" >&2
  exit 1
}

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
lease_root="$tmpdir/lease-root"
mkdir -p "$lease_root"
export HOST_VERIFICATION_LEASE_ROOT="$lease_root"

# Durable-scope evidence needs a real git repo (read-durable-test-result.sh
# resolves HEAD/worktree state from it) -- a private copy of just the
# scripts this exercises.
repo="$tmpdir/repo"
mkdir -p "$repo/scripts"
cp "$ROOT/scripts/verify-local-status.sh" "$ROOT/scripts/read-durable-test-result.sh" \
  "$ROOT/scripts/run-durable-test-suite.sh" "$ROOT/scripts/host-verification-lease.sh" \
  "$repo/scripts/"
cp "$ROOT/.gitignore" "$repo/.gitignore"
git -C "$repo" init -q
git -C "$repo" config user.email verify-local-status-test@example.invalid
git -C "$repo" config user.name verify-local-status-test
touch "$repo/initial"
git -C "$repo" add -A
git -C "$repo" commit -qm initial

wait_for() {
  # wait_for <path>
  attempts=0
  while [ ! -e "$1" ]; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 100 ]; then
      echo "$1 never appeared within 10s" >&2
      exit 1
    fi
    sleep 0.1
  done
}

# --- 1. a fresh worktree: every scope NONE --------------------------------

out1="$(cd "$repo" && sh scripts/verify-local-status.sh)"
for scope in full ai-long ai-playability perf; do
  printf '%s\n' "$out1" | grep -Eq "^NONE +$scope " || {
    echo "scope $scope was not reported NONE on a fresh worktree:" >&2
    printf '%s\n' "$out1" >&2
    exit 1
  }
done

# --- 2. durable DONE (passed) and DONE (failed) --------------------------

( cd "$repo" && sh scripts/run-durable-test-suite.sh ai-playability -- true ) > /dev/null 2>&1
( cd "$repo" && sh scripts/run-durable-test-suite.sh perf -- sh -c 'exit 1' ) > /dev/null 2>&1 || true

out2="$(cd "$repo" && sh scripts/verify-local-status.sh)"
printf '%s\n' "$out2" | grep -Eq '^DONE +ai-playability .*passed' || {
  echo "a passed durable run was not reported DONE/passed:" >&2
  printf '%s\n' "$out2" >&2
  exit 1
}
printf '%s\n' "$out2" | grep -Eq '^DONE +perf .*failed' || {
  echo "a failed durable run was not reported DONE/failed:" >&2
  printf '%s\n' "$out2" >&2
  exit 1
}

# --- 3. durable RUNNING, then ABANDONED once both the supervisor and the
#        real registered job are gone -------------------------------------
#
# The supervisor's own recorded pid (from .running's pid= field) is used
# for the kill, NOT this backgrounded subshell's own $! -- `(cd "$repo" &&
# sh ...) &` backgrounds a wrapper subshell whose child is the actual
# run-durable-test-suite.sh process, so killing $! only kills the wrapper
# and leaves the real supervisor free to run its own EXIT trap normally
# (observed directly: it caught the job's death via `wait` and wrote an
# ordinary DONE/failed(137) result instead of ever being abandoned).

( cd "$repo" && sh scripts/run-durable-test-suite.sh full -- sleep 30 ) > /dev/null 2>&1 &
wrapper_pid=$!
wait_for "$repo/.verification/full-suite.job-pid"
wait_for "$repo/.verification/full-suite.running"
real_job_pid="$(cat "$repo/.verification/full-suite.job-pid")"
supervisor_pid="$(sed -n 's/^pid=//p' "$repo/.verification/full-suite.running" | head -n 1)"

out3="$(cd "$repo" && sh scripts/verify-local-status.sh)"
printf '%s\n' "$out3" | grep -Eq '^RUNNING +full ' || {
  echo "an active durable run was not reported RUNNING:" >&2
  printf '%s\n' "$out3" >&2
  exit 1
}

# Kill the real supervisor before it can react to the job's death, THEN
# kill the (now-orphaned, still-running) job separately -- killing both at
# once races the supervisor's own `wait` reaping the job first and exiting
# cleanly, which is not the abandonment scenario this asserts.
kill -9 "$supervisor_pid" 2>/dev/null || true
attempts=0
while hvl_pid_is_live "$supervisor_pid" 2>/dev/null; do
  attempts=$((attempts + 1))
  [ "$attempts" -lt 50 ] || { echo "supervisor pid $supervisor_pid never died" >&2; exit 1; }
  sleep 0.1
done
kill -9 "$real_job_pid" 2>/dev/null || true
wait "$wrapper_pid" 2>/dev/null || true

attempts=0
while :; do
  out4="$(cd "$repo" && sh scripts/verify-local-status.sh)"
  printf '%s\n' "$out4" | grep -Eq '^ABANDONED +full ' && break
  attempts=$((attempts + 1))
  if [ "$attempts" -ge 30 ]; then
    echo "a durable run whose supervisor and real job are both dead was never reported ABANDONED:" >&2
    printf '%s\n' "$out4" >&2
    exit 1
  fi
  sleep 0.2
done
rm -rf "$repo/.verification"

# --- 4. the JSON view is one valid object with the documented keys ---------

(cd "$repo" && sh scripts/verify-local-status.sh --json) > "$tmpdir/status.json"
python3 -c '
import json, sys
data = json.load(open(sys.argv[1]))
missing = {"timestamp", "disabled", "builds", "orphans"} - set(data)
assert not missing, missing
assert not {"mutex", "lanes", "waiters"} & set(data), sorted(data)
' "$tmpdir/status.json" || {
  echo "the JSON status is not the documented object:" >&2
  cat "$tmpdir/status.json" >&2
  exit 1
}

echo "all verify-local-status scenarios passed"
