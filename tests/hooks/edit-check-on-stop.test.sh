#!/usr/bin/env bash
# Smoke test (#2000): edit-check-on-stop.sh blocks the stop (exit 2) when the edit-time check fails, passes when it
# passes, never blocks a continuation (stop_hook_active), honours CONQUESTORIA_EDIT_CHECK=off, and never blocks on a
# check that could not run. A fake run-with-mise.sh stands in for the real check.
set -u
HOOK="$(cd "$(dirname "$0")/../.." && pwd)/.claude/hooks/edit-check-on-stop.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fail=0

repo="$tmp/repo"; mkdir -p "$repo/scripts"
git -c init.defaultBranch=main init -q "$repo"
: > "$repo/scripts/edit-check.mjs"
cat > "$repo/scripts/run-with-mise.sh" <<'FAKE'
#!/bin/sh
printf '%s\n' "$*" > "$FAKE_ARGV"
echo "fake check output"
exit "${FAKE_RC:-0}"
FAKE
chmod +x "$repo/scripts/run-with-mise.sh"
export FAKE_ARGV="$tmp/argv"

run() { # run <expected rc> <payload> <label> [env assignments...]
  local expected="$1" payload="$2" label="$3"; shift 3
  local out rc
  out=$(printf '%s' "$payload" | env "$@" bash "$HOOK" 2>&1); rc=$?
  if [ "$rc" != "$expected" ]; then echo "FAIL ($label): expected exit $expected, got $rc: $out"; fail=1; fi
  LAST_OUT="$out"
}
payload=$(jq -n --arg cwd "$repo" '{hook_event_name:"Stop",stop_hook_active:false,cwd:$cwd}')

run 2 "$payload" 'failing check blocks the stop' FAKE_RC=1
printf '%s' "$LAST_OUT" | grep -q 'fake check output' || { echo "FAIL: the check's output is not shown: $LAST_OUT"; fail=1; }
grep -qx 'node scripts/edit-check.mjs --if-changed' "$FAKE_ARGV" || { echo "FAIL: wrong command: $(cat "$FAKE_ARGV")"; fail=1; }
run 0 "$payload" 'passing check lets the stop through' FAKE_RC=0
[ -z "$LAST_OUT" ] || { echo "FAIL: a passing check should print nothing: $LAST_OUT"; fail=1; }
run 0 "$payload" 'a check that could not run never blocks' FAKE_RC=2

rm -f "$FAKE_ARGV"
run 0 "$(jq -n --arg cwd "$repo" '{stop_hook_active:true,cwd:$cwd}')" 'a continuation is never blocked' FAKE_RC=1
[ ! -e "$FAKE_ARGV" ] || { echo "FAIL: the check ran during a continuation"; fail=1; }
run 0 "$payload" 'CONQUESTORIA_EDIT_CHECK=off disables it' FAKE_RC=1 CONQUESTORIA_EDIT_CHECK=off
[ ! -e "$FAKE_ARGV" ] || { echo "FAIL: the check ran while disabled"; fail=1; }
mkdir -p "$tmp/plain"
run 0 "$(jq -n --arg cwd "$tmp/plain" '{stop_hook_active:false,cwd:$cwd}')" 'outside a repository' FAKE_RC=1 CLAUDE_PROJECT_DIR="$tmp/plain"

[ "$fail" = 0 ] && echo "ok edit-check-on-stop"
exit "$fail"
