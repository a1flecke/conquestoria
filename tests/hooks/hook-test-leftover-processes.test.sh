#!/usr/bin/env bash
# A hook test must stop every process it starts (#2085): tests/hooks/run.sh fails a test that leaves one running and
# stops exactly that pid (lib/leftover-processes.sh).
#   1. a test that leaves a polling loop behind fails, is named, and the loop is stopped;
#   2. a background child that exits within the grace period is not a leftover;
#   3. a test that starts nothing in the background passes.

set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
. "$ROOT/tests/hooks/lib/process-running.sh" || exit 1
tmp="$(mktemp -d)"
leak_pid_file="$tmp/leak.pid"
cleanup() {
  # If the guard failed to stop the fixture's loop, stop that one pid here: this test started it.
  if [ -s "$leak_pid_file" ]; then kill "$(cat "$leak_pid_file")" 2>/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

iso="$tmp/iso"
mkdir -p "$iso/tests/hooks/lib" "$iso/scripts" "$tmp/bin" "$tmp/runtmp"
cp "$ROOT/tests/hooks/run.sh" "$iso/tests/hooks/run.sh"
cp "$ROOT/tests/hooks/lib/"*.sh "$iso/tests/hooks/lib/"
cp "$ROOT/scripts/host-verification-lease.sh" "$iso/scripts/host-verification-lease.sh"
printf '#!/bin/sh\nexit 0\n' > "$tmp/bin/yarn"
chmod +x "$tmp/bin/yarn"

# The leaky fixture is the #2085 shape: a helper polls for a file that never appears, and the test exits without it.
cat > "$iso/tests/hooks/leaky.test.sh" <<'FIXTURE'
#!/usr/bin/env bash
sh -c 'while [ ! -e /nonexistent/release ]; do sleep 0.1; done' &
echo "$!" > "$HOOK_TEST_FIXTURE_LEAK_PID_FILE"
exit 0
FIXTURE
cat > "$iso/tests/hooks/tidy.test.sh" <<'FIXTURE'
#!/usr/bin/env bash
sleep 1 &
exit 0
FIXTURE
printf '#!/usr/bin/env bash\nexit 0\n' > "$iso/tests/hooks/clean.test.sh"
printf '1 clean.test.sh\n1 leaky.test.sh\n1 tidy.test.sh\n' > "$iso/tests/hooks/time-budgets.txt"

status=0
env -u CI PATH="$tmp/bin:$PATH" TMPDIR="$tmp/runtmp" HOOK_TEST_LEFTOVER_GRACE_SECONDS=3 \
  HOOK_TEST_FIXTURE_LEAK_PID_FILE="$leak_pid_file" bash "$iso/tests/hooks/run.sh" > "$tmp/out" 2>&1 || status=$?

[ "$status" -ne 0 ] || fail "1: a test that left a process running passed: $(cat "$tmp/out")"
grep -q '^leaky.test.sh: left processes running after it finished' "$tmp/out" || fail "1: run.sh did not name the leaky test: $(cat "$tmp/out")"
grep -q '^FAIL leaky.test.sh' "$tmp/out" || fail "1: the leaky test was not marked FAIL: $(cat "$tmp/out")"
leak_pid="$(cat "$leak_pid_file" 2>/dev/null || true)"
[ -n "$leak_pid" ] || fail "1: the fixture did not record its loop's pid: $(cat "$tmp/out")"
grep -q "^ *$leak_pid " "$tmp/out" || fail "1: run.sh did not list the leftover pid $leak_pid: $(cat "$tmp/out")"
! process_running "$leak_pid" || fail "1: run.sh left the leftover loop $leak_pid running"
echo "ok 1: a test that leaves a polling loop behind fails, is named, and its loop is stopped"

grep -q '^PASS tidy.test.sh' "$tmp/out" || fail "2: a child that exits within the grace was blamed: $(cat "$tmp/out")"
! grep -q '^tidy.test.sh: left processes' "$tmp/out" || fail "2: a child that exits within the grace was reported: $(cat "$tmp/out")"
echo "ok 2: a background child that exits within the grace period is not a leftover"

grep -q '^PASS clean.test.sh' "$tmp/out" || fail "3: a test that starts nothing did not pass: $(cat "$tmp/out")"
echo "ok 3: a test that starts nothing in the background passes"
