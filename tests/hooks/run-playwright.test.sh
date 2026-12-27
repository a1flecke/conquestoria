#!/usr/bin/env bash
# scripts/run-playwright.sh (#2117): `playwright test` runs as a registered run, so a "browser" it leaves running is
# stopped by pid when the run ends -- normally or after an interrupt -- and every package.json script that runs
# `playwright test` goes through it. An orphaned headless Firefox once ran for 10 days at about one core (#2085).
set -u

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
. "$ROOT/tests/hooks/lib/hermetic-env.sh"
hook_test_fixture_scheduler
tmp="$(mktemp -d)"
leak_pids="$tmp/leak-pids"
: > "$leak_pids"
cleanup() {
  for p in $(cat "$tmp/leak-pids" "$tmp/interrupt-pids" 2>/dev/null); do kill -KILL "$p" 2>/dev/null || true; done
  rm -rf "$tmp"
}
trap cleanup EXIT
export HOST_VERIFICATION_LEASE_ROOT="$tmp/scope/push-verification-lease"
# The leftover grace is a deliberate wait in these scenarios; one second is enough to prove it.
export RUN_MARKER_GRACE_SECONDS=1
fail=0
. "$ROOT/tests/hooks/lib/process-running.sh" || exit 1
alive() { process_running "$1"; }

# A fake `playwright` that starts a stand-in browser and leaves it behind; with FAKE_PLAYWRIGHT_HANG it then waits
# (to be interrupted), else it exits with FAKE_PLAYWRIGHT_STATUS.
mkdir -p "$tmp/bin"
# Fail deterministically if a second owner could reap the browser before run_marker_end.
# Forward the fake job so both cleanup assertions still run and never enter the real queue.
export SUPERVISOR_CALLS="$tmp/supervisor-calls"
cat > "$tmp/bin/python3" <<'EOF'
#!/bin/sh
echo "$*" >> "$SUPERVISOR_CALLS"
case "$2" in */verification-supervisor.py) shift 3; exec "$@" ;; *) exit 97 ;; esac
EOF
chmod +x "$tmp/bin/python3"
cat > "$tmp/bin/playwright" <<'EOF'
#!/bin/sh
[ "$1" = test ] || { echo "fake playwright: expected 'test', got '$1'" >&2; exit 64; }
if [ -n "${FAKE_PLAYWRIGHT_HANG:-}" ]; then trap 'exit 0' TERM INT; fi
sleep 30 &
browser=$!
echo "args: $*"
echo "$browser" >> "$LEAK_PIDS"
if [ -n "${FAKE_PLAYWRIGHT_HANG:-}" ]; then
  wait "$browser"
fi
exit "${FAKE_PLAYWRIGHT_STATUS:-0}"
EOF
chmod +x "$tmp/bin/playwright"

# --- 1. the run ends: Playwright's exit code comes back, its leftover browser is stopped ---------------------------
(cd "$ROOT" && PATH="$tmp/bin:$PATH" LEAK_PIDS="$leak_pids" FAKE_PLAYWRIGHT_STATUS=3 \
  sh scripts/run-playwright.sh tests/e2e/x.spec.ts --workers=1) > "$tmp/run1.log" 2>&1
rc=$?
[ "$rc" = 3 ] || { echo "FAIL 1: exit code $rc, not Playwright's 3"; cat "$tmp/run1.log"; fail=1; }
grep -q 'args: test tests/e2e/x.spec.ts --workers=1' "$tmp/run1.log" || { echo "FAIL 1: arguments not passed"; fail=1; }
browser="$(sed -n '1p' "$leak_pids")"
[ -n "$browser" ] && grep -q "^ *$browser " "$tmp/run1.log" ||
  { echo "FAIL 1: browser pid missing from report"; cat "$tmp/run1.log"; fail=1; }
alive "$browser" && { echo "FAIL 1: the leftover browser $browser is still running"; fail=1; }
grep -q 'playwright left processes running after it finished' "$tmp/run1.log" ||
  { echo "FAIL 1: the leftover was not reported"; cat "$tmp/run1.log"; fail=1; }

# --- 2. the wrapper is interrupted: it exits 143 and still stops the browser ---------------------------------------
leak_pids="$tmp/interrupt-pids"
: > "$leak_pids"
(cd "$ROOT" && PATH="$tmp/bin:$PATH" LEAK_PIDS="$leak_pids" FAKE_PLAYWRIGHT_HANG=1 \
  exec sh scripts/run-playwright.sh) > "$tmp/run2.log" 2>&1 &
wrapper=$!
for _ in $(seq 1 50); do [ -s "$leak_pids" ] && break; sleep 0.1; done
[ -s "$leak_pids" ] || { echo "FAIL 2: interrupt fixture never started"; fail=1; }
kill -TERM "$wrapper"
wait "$wrapper"
rc=$?
[ "$rc" = 143 ] || { echo "FAIL 2: an interrupted run exited $rc, not 143"; cat "$tmp/run2.log"; fail=1; }
browser="$(sed -n '1p' "$leak_pids")"
[ -n "$browser" ] && alive "$browser" && { echo "FAIL 2: the browser $browser outlived the interrupted run"; fail=1; }
[ ! -s "$SUPERVISOR_CALLS" ] || { echo "FAIL: competing supervisor in marker test"; cat "$SUPERVISOR_CALLS"; fail=1; }

# Check admission without starting a browser or touching the shared queue.
cat > "$tmp/bin/python3" <<'EOF'
#!/bin/sh
echo "reservation=$3"
EOF
chmod +x "$tmp/bin/python3"
check_reservation() {
  local expected="$1"
  shift
  (cd "$ROOT" && unset CI VERIFICATION_PARENT_TICKET && PATH="$tmp/bin:$PATH" \
    sh scripts/run-playwright.sh "$@") > "$tmp/reservation.log" 2>&1
  grep -Fxq "reservation=$expected" "$tmp/reservation.log" || {
    cat "$tmp/reservation.log"
    echo "FAIL: expected $expected for $*"
    fail=1
  }
}
check_reservation focused --list
check_reservation focused --list --shard=2/2
check_reservation browser --shard=1/2
check_reservation browser --list --config=elsewhere

# --- 3. every package.json script that runs `playwright test` goes through the wrapper -----------------------------
bypass="$(sed -n 's/^ *"\([^"]*\)": *"\(.*\)",\{0,1\}$/\1	\2/p' "$ROOT/package.json" |
  awk -F'\t' '$2 ~ /(^|[ ;&|])playwright test/ && $2 !~ /run-playwright\.sh/ { print $1 }')"
[ -z "$bypass" ] || { echo "FAIL 3: these scripts run 'playwright test' without scripts/run-playwright.sh: $bypass"; fail=1; }
sed -n 's/^ *"\(test:web-smoke[^"]*\)": *"\(.*\)",\{0,1\}$/\2/p' "$ROOT/package.json" | grep -q run-playwright.sh ||
  { echo "FAIL 3: no test:web-smoke script uses scripts/run-playwright.sh"; fail=1; }

[ "$fail" = 0 ] && echo "all run-playwright scenarios passed"
exit "$fail"
