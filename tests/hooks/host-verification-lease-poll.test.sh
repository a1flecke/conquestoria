#!/usr/bin/env bash
# HOST_VERIFICATION_LEASE_POLL_SECONDS sets how long both waits of the lease library (the publication mutex and a
# capacity slot) sleep between polls (#2110). It defaults to one second; a value that is not a positive number falls
# back to one second, so a typo can never turn a wait into a busy loop. Tests that drive a waiter through many polls
# set it low instead of waiting out real seconds.
#
# A PATH shim for `sleep` records the interval of the waiter's first poll and then signals the waiter, so every case
# ends at its first sleep and no case waits on a timer.

set -eu
unset CI HOST_VERIFICATION_LEASE_DISABLE HVL_CAPACITY_LANE HVL_WAIT_DEADLINE_EPOCH HOST_VERIFICATION_LEASE_POLL_SECONDS \
  HOST_VERIFICATION_FOREGROUND_BUDGET HOST_VERIFICATION_LEASE_BUDGET || true
for v in $(env | sed -n 's/^\(HVL_\(BUDGET\|LEASE\)_DEPTH_[^=]*\)=.*/\1/p'); do unset "$v"; done

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPTS="$ROOT/scripts"
tmp="$(mktemp -d)"
trap 'touch "$tmp/release"; wait 2>/dev/null || true; rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

mkdir -p "$tmp/shim"
real_sleep="$(command -v sleep)"
cat > "$tmp/shim/sleep" <<EOF
#!/bin/sh
# Records the waiter's poll interval, then cancels the waiter: its first poll is all a case needs.
printf '%s\n' "\$*" >> "\$SLEEP_LOG"
kill -TERM "\$PPID"
"$real_sleep" 0.01
EOF
chmod +x "$tmp/shim/sleep"

# wait_for <file>: the holder has taken what the waiter will queue behind.
wait_for() {
  tries=0
  while [ ! -e "$1" ]; do
    [ "$tries" -lt 500 ] || fail "the holder never started ($1)"
    sleep 0.02; tries=$((tries + 1))
  done
}

# Holders: each keeps its lock until the test touches "$tmp/release", or its temp directory is gone (#2085: the EXIT
# trap's `wait` does not wait for the job, a grandchild). The job is a background child, so the holder stops promptly.
hold_job='touch "$HELD"; while [ ! -e "$RELEASE" ] && [ -d "$TMPD" ]; do sleep 0.05; done'
export HOST_VERIFICATION_LEASE_ROOT="$tmp/scope/root" HOST_VERIFICATION_BACKGROUND_BUDGET=1 RELEASE="$tmp/release" TMPD="$tmp"
mkdir -p "$HOST_VERIFICATION_LEASE_ROOT"
HELD="$tmp/mutex-held" sh "$SCRIPTS/run-under-host-lease.sh" mutex-holder -- sh -c "$hold_job" > "$tmp/mutex-holder.log" 2>&1 &
HELD="$tmp/slot-held" SCRIPTS="$SCRIPTS" HOLD_JOB="$hold_job" sh -c '
  . "$SCRIPTS/host-verification-lease.sh"
  hvl_acquire_budget_slot full
  trap hvl_release_budget_slot EXIT
  hvl_run_registering_job sh -c "$HOLD_JOB"
' > "$tmp/slot-holder.log" 2>&1 &
wait_for "$tmp/mutex-held"
wait_for "$tmp/slot-held"

# first_poll <wait> <value or "unset">: the interval the waiter's first poll slept for.
first_poll() {
  log="$tmp/sleeps-$1-$2"
  : > "$log"
  if [ "$2" = unset ]; then poll_env=''; else poll_env="HOST_VERIFICATION_LEASE_POLL_SECONDS=$2"; fi
  case "$1" in
    mutex) program='exec sh "$SCRIPTS/run-under-host-lease.sh" waiter -- true' ;;
    slot) program='. "$SCRIPTS/host-verification-lease.sh"; hvl_acquire_budget_slot full; trap hvl_release_budget_slot EXIT; true' ;;
  esac
  env $poll_env PATH="$tmp/shim:$PATH" SLEEP_LOG="$log" SCRIPTS="$SCRIPTS" HOST_VERIFICATION_LEASE_REPORT_SECONDS=60 \
    sh -c "$program" > "$tmp/waiter.log" 2>&1 || true
  head -n 1 "$log"
}

for wait in mutex slot; do
  for case_ in 'unset 1' '0.05 0.05' '2 2' 'abc 1' '0 1' '0.0 1' '-1 1' '1.2.3 1' '. 1'; do
    set -- $case_
    got="$(first_poll "$wait" "$1")"
    [ "$got" = "$2" ] || fail "$wait wait with HOST_VERIFICATION_LEASE_POLL_SECONDS=$1 polled every '$got', expected '$2' ($(cat "$tmp/waiter.log"))"
  done
done

echo "ok"
