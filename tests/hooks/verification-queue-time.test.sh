#!/usr/bin/env bash
# A runaway ceiling measures a run, never the queue in front of it, and a job tree
# that holds a capacity slot never queues for a second one.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$ROOT/scripts/host-verification-lease.sh"
tmp="$(mktemp -d)"
cleanup_pids=""
cleanup() {
  for pid in $cleanup_pids; do kill "$pid" 2>/dev/null || true; done
  rm -rf "$tmp"
}
trap cleanup EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

run_node() {
  if command -v node >/dev/null 2>&1; then
    node "$@"
  else
    "$ROOT/scripts/run-with-mise.sh" node "$@"
  fi
}

wait_for() {
  waited=0
  while [ ! -e "$1" ]; do
    sleep 0.1
    waited=$((waited + 1))
    [ "$waited" -lt 200 ] || fail "timed out waiting for $1"
  done
}

cat > "$tmp/holder.sh" <<'EOF'
#!/bin/sh
set -eu
. "$LIB"
hvl_acquire_budget_slot "$1"
: > "$2"
while [ ! -e "$3" ]; do sleep 0.1; done
[ -z "${4:-}" ] || : > "$4"
hvl_release_budget_slot
EOF

start_holder() {
  LIB="$LIB" HVL_CAPACITY_LANE="$1" sh "$tmp/holder.sh" "$2" "$3" "$4" "${5:-}" >"$tmp/$2.out" 2>&1 &
  cleanup_pids="$cleanup_pids $!"
  wait_for "$3"
}

# --- 1. The push gate starts its test-phase timer only after its slot is held ---
gate="$tmp/gate"
mkdir -p "$gate/scripts" "$gate/bin"
cp "$ROOT/scripts/verify-before-push.sh" "$LIB" "$gate/scripts/"
printf 'export default {};\n' > "$gate/scripts/run-with-timeout.mjs"
cat > "$gate/scripts/verification-supervisor.py" <<'EOF'
import os, sys
assert not os.getenv('HVL_RUNAWAY_TIMER')
assert os.environ['VERIFICATION_PRIORITY'] == '0'
assert os.environ['VERIFICATION_CALLER'] == 'pre-push'
os.environ['VERIFICATION_PARENT_TICKET'] = sys.argv[1]
os.execvp(sys.argv[2], sys.argv[2:])
EOF
cat > "$gate/bin/node" <<'EOF'
#!/bin/sh
label="$3"
case "$label/$VERIFICATION_PARENT_TICKET" in
  'test suite/heavy'|'production build/build') ;;
  *) echo "timer started without matching admission: $label" >&2; exit 97 ;;
esac
depth="$(env | grep -c '^HVL_BUDGET_DEPTH_' || true)"
released=no
[ -e "$RELEASED_MARK" ] && released=yes
printf '%s|depth=%s|holders-released=%s\n' "$label" "$depth" "$released" >> "$TIMER_LOG"
shift 3
[ "$1" = "--" ] || exit 98
shift
exec "$@"
EOF
cat > "$gate/bin/yarn" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$gate/bin/node" "$gate/bin/yarn"
(
  export HOST_VERIFICATION_LEASE_ROOT="$tmp/gate-lease/push-verification-lease"
  export HOST_VERIFICATION_BACKGROUND_BUDGET=1
  start_holder foreground fg-holder "$tmp/fg-ready" "$tmp/release" "$tmp/fg-released"
  start_holder background bg-holder "$tmp/bg-ready" "$tmp/release"
  ( sleep 2; : > "$tmp/release" ) &
  cd "$gate"
  unset CI VERIFICATION_PARENT_TICKET
  PATH="$gate/bin:$PATH" TIMER_LOG="$tmp/timer.log" RELEASED_MARK="$tmp/fg-released" \
    sh scripts/verify-before-push.sh --no-mise
) > "$tmp/gate.out" 2>&1 || { cat "$tmp/gate.out" >&2; fail "1: the push gate failed"; }
grep -Fxq 'test suite|depth=1|holders-released=yes' "$tmp/timer.log" \
  || { cat "$tmp/timer.log" >&2; fail "1: the test-phase timer started before the gate held its slot"; }
grep -Fq 'waiting for a' "$tmp/gate.out" || fail "1: the gate never queued, so the scenario proved nothing"
echo "ok 1: the push gate queues first and starts its timer only once it holds a slot"

# --- 2. A job tree holding a slot in one lane does not queue for the other ---
(
  export HOST_VERIFICATION_LEASE_ROOT="$tmp/nest-lease/push-verification-lease"
  export HOST_VERIFICATION_BACKGROUND_BUDGET=1
  start_holder background bg-full "$tmp/nest-bg-ready" "$tmp/nest-release"
  HVL_CAPACITY_LANE=foreground sh -c '
    set -eu
    . "$1"
    hvl_acquire_budget_slot outer
    sh -c ". \"\$1\"; hvl_acquire_budget_slot inner; printf \"nested=%s\n\" \"\$HVL_BUDGET_NESTED\"; hvl_release_budget_slot" _ "$1" > "$2" &
    child=$!
    waited=0
    while kill -0 "$child" 2>/dev/null; do
      sleep 0.1
      waited=$((waited + 1))
      [ "$waited" -lt 100 ] || { kill "$child"; echo "inner acquisition queued behind the full background lane" >&2; exit 1; }
    done
    wait "$child"
    hvl_release_budget_slot
  ' _ "$LIB" "$tmp/nested.out"
  : > "$tmp/nest-release"
) || fail "2: a foreground holder queued for a background slot"
grep -Fxq 'nested=1' "$tmp/nested.out" || fail "2: the inner acquisition was not treated as nested"
echo "ok 2: a slot holder's descendants never queue for a second slot"

# --- 3. A slot acquisition inside a runaway timer fails instead of queueing on its clock ---
export HOST_VERIFICATION_LEASE_ROOT="$tmp/timer-lease/push-verification-lease"
set +e
run_node "$ROOT/scripts/run-with-timeout.mjs" 30 guard-probe -- \
  sh -c '. "$1"; hvl_acquire_budget_slot inside-timer' _ "$LIB" > "$tmp/guard.out" 2>&1
guard_status=$?
set -e
[ "$guard_status" -eq 2 ] || { cat "$tmp/guard.out" >&2; fail "3: an acquisition inside a runaway timer exited $guard_status, expected 2"; }
grep -Fq "inside the 'guard-probe' runaway timer" "$tmp/guard.out" || fail "3: the guard did not name the timer"
sh -c '
  set -eu
  . "$1"
  hvl_acquire_budget_slot before-timer
  node "$2" 30 guard-ok -- sh -c ". \"\$1\"; hvl_acquire_budget_slot inside; hvl_release_budget_slot" _ "$1"
  hvl_release_budget_slot
' _ "$LIB" "$ROOT/scripts/run-with-timeout.mjs" > "$tmp/guard-ok.out" 2>&1 \
  || { cat "$tmp/guard-ok.out" >&2; fail "3: a slot acquired before the timer was refused inside it"; }
unset HOST_VERIFICATION_LEASE_ROOT
echo "ok 3: queueing inside a runaway timer is refused; acquiring first is accepted"

# --- 4. A won wait is logged to HVL_WAIT_LOG_FILE, for the mutex and for a capacity slot ---
# The holder releases only after the waiter has registered, plus 1.1s, so the logged wait is at least 1s by construction.
cat > "$tmp/ordered-holder.sh" <<'EOF'
#!/bin/sh
set -eu
. "$LIB"
case "$1" in
  mutex) hvl_acquire ordered-holder ;;
  slot) hvl_acquire_budget_slot ordered-holder ;;
esac
: > "$2"
until [ -n "$(ls "$3" 2>/dev/null)" ]; do sleep 0.1; done
sleep 1.1
case "$1" in
  mutex) hvl_release ;;
  slot) hvl_release_budget_slot ;;
esac
EOF
for kind in mutex slot; do
  root="$tmp/wait-log-$kind/push-verification-lease"
  case "$kind" in
    mutex) waiting="$root/waiting" ;;
    slot) waiting="$tmp/wait-log-$kind/budget/waiting" ;;
  esac
  HOST_VERIFICATION_LEASE_ROOT="$root" HOST_VERIFICATION_BACKGROUND_BUDGET=1 LIB="$LIB" \
    sh "$tmp/ordered-holder.sh" "$kind" "$tmp/$kind-held" "$waiting" > "$tmp/$kind-holder.out" 2>&1 &
  cleanup_pids="$cleanup_pids $!"
  wait_for "$tmp/$kind-held"
  : > "$tmp/$kind-waits.log"
  HOST_VERIFICATION_LEASE_ROOT="$root" HOST_VERIFICATION_BACKGROUND_BUDGET=1 HVL_WAIT_LOG_FILE="$tmp/$kind-waits.log" \
    sh -c '
      . "$1"
      case "$2" in
        mutex) hvl_acquire logged-waiter; hvl_release ;;
        slot) hvl_acquire_budget_slot logged-waiter; hvl_release_budget_slot ;;
      esac
    ' _ "$LIB" "$kind" > "$tmp/$kind-waiter.out" 2>&1 || { cat "$tmp/$kind-waiter.out" >&2; fail "4: the $kind waiter failed"; }
  logged="$(awk '{ total += $1 } END { print total + 0 }' "$tmp/$kind-waits.log")"
  [ "$logged" -ge 1 ] || fail "4: a won $kind wait logged ${logged}s, expected at least 1s"
done
echo "ok 4: won waits for the mutex and a capacity slot are logged for the runaway ceiling"

echo "all verification queue-time scenarios passed"
