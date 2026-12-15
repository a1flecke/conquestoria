# shellcheck shell=sh
# Sourced by tests/hooks/run.sh. A hook test must stop every process it starts (#2085).
#
# Why: a background helper that waits for a file its test's EXIT trap creates and then deletes in the same breath never
# sees it, and polls forever with no parent. One such test left two of them behind on every local run; 156 had piled up
# on the shared host, starting about 1,500 processes a second and burning about 3.5 cores around the clock. CI never
# noticed, because its runners are thrown away after each job.
#
# How: run.sh opens a marker file on descriptor HOOK_TEST_MARKER_FD in the subshell that runs the test, so every
# process the test starts inherits it (a process that closes it on purpose is out of reach, never falsely blamed).
# After the test, whoever still holds the marker open is the test's leftover. Detection only reads; the runner stops
# exactly the pids it lists, never a name or a process group.

HOOK_TEST_MARKER_FD=197

# hook_test_marker_holders <marker file>: the pids (one per line) of live processes holding the file open.
hook_test_marker_holders() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -t -- "$1" 2>/dev/null | LC_ALL=C sort -un
  elif [ -d /proc/self/fd ]; then
    for hook_test_fd in /proc/[0-9]*/fd/*; do
      [ "$(readlink "$hook_test_fd" 2>/dev/null)" = "$1" ] || continue
      hook_test_pid="${hook_test_fd#/proc/}"
      echo "${hook_test_pid%%/*}"
    done | LC_ALL=C sort -un
  fi
}

# hook_test_leftover_pids <marker file> <grace seconds>: waits up to the grace for the test's processes to exit, then
# prints the pids still holding the marker. A helper's last child exiting a moment after the test is not a leftover.
hook_test_leftover_pids() {
  hook_test_now="$(date +%s)"
  hook_test_deadline=$(( ${hook_test_now:-0} + $2 ))
  while :; do
    hook_test_pids="$(hook_test_marker_holders "$1")"
    [ -n "$hook_test_pids" ] || return 0
    hook_test_now="$(date +%s)"
    # An empty clock reads "deadline reached" (shell-scripts.md).
    [ -n "$hook_test_now" ] && [ "$hook_test_now" -lt "$hook_test_deadline" ] || break
    sleep 0.2
  done
  printf '%s\n' "$hook_test_pids"
}

# hook_test_stop_leftovers <pid>...: describes each leftover, then stops it (TERM, then KILL for whatever ignores it).
hook_test_stop_leftovers() {
  for hook_test_pid in "$@"; do
    ps -o pid=,command= -p "$hook_test_pid" 2>/dev/null | cut -c1-200 | sed 's/^/  /'
  done
  kill -TERM "$@" 2>/dev/null || true
  sleep 0.5
  for hook_test_pid in "$@"; do
    kill -0 "$hook_test_pid" 2>/dev/null && kill -KILL "$hook_test_pid" 2>/dev/null
  done
  return 0
}
