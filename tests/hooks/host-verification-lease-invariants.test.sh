#!/usr/bin/env bash
# Invariants the lease library enforces at run time, each of which was once only a convention:
#   1. a capacity that is not a positive integer fails loudly instead of admitting nobody, forever;
#   2. a process tree holds at most one capacity slot per host scope: a descendant of ANY slot holder (a foreground
#      one included) nests instead of queueing behind its own ancestor;
#   3. one process never holds two slots (hold-and-wait across scopes);
#   4. lock order: the mutex is never requested while holding a capacity slot of the same scope;
#   5. the foreground overflow path reclaims an abandoned background slot instead of treating it as busy;
#   6. a cancellation that interrupts the owner-record rewrite (job registration) still removes the whole lease.

set -eu
unset CI HOST_VERIFICATION_LEASE_DISABLE HVL_CAPACITY_LANE HVL_ALLOW_BG_OVERFLOW HVL_BUDGET_LANE HVL_WAIT_DEADLINE_EPOCH \
  HOST_VERIFICATION_FOREGROUND_BUDGET HOST_VERIFICATION_BACKGROUND_BUDGET HOST_VERIFICATION_LEASE_BUDGET \
  DURABLE_FAILURE_KIND_FILE DURABLE_JOB_PID_FILE || true
for v in $(env | sed -n 's/^\(HVL_\(BUDGET\|LEASE\)_DEPTH_[^=]*\)=.*/\1/p'); do unset "$v"; done

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$ROOT/scripts/host-verification-lease.sh"
tmp="$(mktemp -d)"
# The holders in scenarios 2 and 5 are grandchildren, so `wait` does not wait for them: each also stops once "$tmp" is
# gone. Polling only for the release file stranded two of them on every local run, forever (#2085).
trap 'touch "$tmp/release"; wait 2>/dev/null || true; rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
export LIB TMPD="$tmp"

# run_bounded <seconds> <script> -- runs a script that must finish (not hang); prints its exit status.
run_bounded() {
  sh -c "$2" >"$tmp/out" 2>&1 &
  rb_pid=$!
  rb_waited=0
  while kill -0 "$rb_pid" 2>/dev/null; do
    rb_waited=$((rb_waited + 1))
    if [ "$rb_waited" -gt $(( $1 * 10 )) ]; then
      kill "$rb_pid" 2>/dev/null || true
      wait "$rb_pid" 2>/dev/null || true
      echo hung
      return 0
    fi
    sleep 0.1
  done
  rb_status=0
  wait "$rb_pid" || rb_status=$?
  echo "$rb_status"
}

# --- 1. invalid capacity -------------------------------------------------------------------------------------------
for bad in 0 abc ''; do
  status="$(HOST_VERIFICATION_LEASE_ROOT="$tmp/s1/push-verification-lease" HOST_VERIFICATION_BACKGROUND_BUDGET="$bad" \
    run_bounded 5 '. "$LIB"; hvl_acquire_budget_slot bad')"
  if [ "$bad" = '' ]; then
    [ "$status" = 0 ] || fail "an unset background capacity did not fall back to the default (status $status)"
  else
    [ "$status" = 2 ] || fail "background capacity '$bad' did not fail loudly (status $status): $(cat "$tmp/out")"
  fi
done
echo "ok 1: a capacity that is not a positive integer fails instead of waiting forever"

# --- 2. a descendant of a FOREGROUND holder nests (one slot per scope, whatever the lane) ------------------------------
status="$(HOST_VERIFICATION_LEASE_ROOT="$tmp/s2/push-verification-lease" HOST_VERIFICATION_FOREGROUND_BUDGET=1 \
  HOST_VERIFICATION_BACKGROUND_BUDGET=1 run_bounded 10 '
  . "$LIB"
  # Fill the background lane with an unrelated holder, so a real background acquisition would have to wait.
  sh -c ". \"\$LIB\"; hvl_acquire_budget_slot other; : > \"\$TMPD/s2-other\"; while [ ! -e \"\$TMPD/release\" ] && [ -d \"\$TMPD\" ]; do sleep 0.1; done; hvl_release_budget_slot" &
  while [ ! -e "$TMPD/s2-other" ]; do sleep 0.1; done
  HVL_CAPACITY_LANE=foreground hvl_acquire_budget_slot push
  sh -c ". \"\$LIB\"; hvl_acquire_budget_slot child; [ \"\$HVL_BUDGET_NESTED\" = 1 ]; hvl_release_budget_slot"
  hvl_release_budget_slot')"
[ "$status" = 0 ] || fail "a descendant of a foreground holder did not nest under its slot (status $status): $(cat "$tmp/out")"
echo "ok 2: a descendant of a foreground holder nests instead of taking (or waiting for) a background slot"

# --- 3. one process, one slot ----------------------------------------------------------------------------------------
status="$(run_bounded 10 '
  . "$LIB"
  HOST_VERIFICATION_LEASE_ROOT="$TMPD/s3a/push-verification-lease" hvl_acquire_budget_slot first
  HOST_VERIFICATION_LEASE_ROOT="$TMPD/s3b/push-verification-lease" hvl_acquire_budget_slot second
  exit 0')"
[ "$status" = 2 ] || fail "a process acquired a second slot while holding one (status $status)"
grep -Fq 'hold-and-wait' "$tmp/out" || fail "the second-slot refusal did not say why: $(cat "$tmp/out")"
# ...while sequential acquire/release/acquire in one process stays legal (run-ai-long-horizon.sh's per-attempt slot).
status="$(HOST_VERIFICATION_LEASE_ROOT="$tmp/s3c/push-verification-lease" run_bounded 10 '
  . "$LIB"
  hvl_acquire_budget_slot a; hvl_release_budget_slot
  hvl_acquire_budget_slot b; [ "$HVL_BUDGET_NESTED" = 0 ]; hvl_release_budget_slot')"
[ "$status" = 0 ] || fail "sequential acquisitions in one process were refused (status $status): $(cat "$tmp/out")"
echo "ok 3: one process never holds two slots, and may reacquire after releasing"

# --- 4. lock order: no mutex while holding capacity ---------------------------------------------------------------------
status="$(HOST_VERIFICATION_LEASE_ROOT="$tmp/s4/push-verification-lease" run_bounded 10 '
  . "$LIB"
  hvl_acquire_budget_slot slot
  sh -c ". \"\$LIB\"; hvl_acquire mutex-after-slot; hvl_release"')"
[ "$status" = 2 ] || fail "a descendant of a slot holder took the mutex of the same scope (status $status)"
grep -Fq 'lock order' "$tmp/out" || fail "the lock-order refusal did not say why: $(cat "$tmp/out")"
# The legal order (mutex, then capacity) and a mutex in a DIFFERENT scope (a test's own sandbox) both still work.
status="$(HOST_VERIFICATION_LEASE_ROOT="$tmp/s4b/push-verification-lease" run_bounded 10 '
  . "$LIB"
  hvl_acquire mutex; hvl_acquire_budget_slot slot; hvl_release_budget_slot; hvl_release
  hvl_acquire_budget_slot slot2
  HOST_VERIFICATION_LEASE_ROOT="$TMPD/s4c/push-verification-lease" sh -c ". \"\$LIB\"; hvl_acquire sandbox; hvl_release"
  hvl_release_budget_slot')"
[ "$status" = 0 ] || fail "a legal lock order was refused (status $status): $(cat "$tmp/out")"
echo "ok 4: the mutex is never requested while holding a slot of the same scope"

# --- 5. overflow reclaims an abandoned background slot -------------------------------------------------------------------
s5="$tmp/s5"
sh -c 'exit 0' & dead_pid=$!; wait "$dead_pid"
mkdir -p "$s5/budget/slot-0"
printf 'pid=%s\nstart_marker=gone\ncommand=killed\nlane=background\n' "$dead_pid" > "$s5/budget/slot-0/owner"
status="$(HOST_VERIFICATION_LEASE_ROOT="$s5/push-verification-lease" HOST_VERIFICATION_FOREGROUND_BUDGET=1 \
  HOST_VERIFICATION_BACKGROUND_BUDGET=1 run_bounded 10 '
  . "$LIB"
  sh -c ". \"\$LIB\"; HVL_CAPACITY_LANE=foreground hvl_acquire_budget_slot fg; : > \"\$TMPD/s5-fg\"; while [ ! -e \"\$TMPD/release\" ] && [ -d \"\$TMPD\" ]; do sleep 0.1; done; hvl_release_budget_slot" &
  while [ ! -e "$TMPD/s5-fg" ]; do sleep 0.1; done
  HVL_CAPACITY_LANE=foreground HVL_ALLOW_BG_OVERFLOW=1 hvl_acquire_budget_slot push
  grep -Fq "pid=$$" "$TMPD/s5/budget/slot-0/owner"
  hvl_release_budget_slot')"
[ "$status" = 0 ] || fail "overflow treated an abandoned background slot as busy (status $status): $(cat "$tmp/out")"
echo "ok 5: foreground overflow reclaims an abandoned background slot"

# --- 6. a signal inside the owner rewrite leaves no lease behind --------------------------------------------------------
# hvl_register_job_pid writes a staged record, then renames it over the owner. A TERM between the two (seen under load in
# host-verification-lease.test.sh scenario 5) used to leave the staged file, so the lease directory was never removed.
# Recreated deterministically: the half-written staged file is in place when the caller's own TERM handler runs.
s6="$tmp/s6/push-verification-lease"
status="$(HOST_VERIFICATION_LEASE_ROOT="$s6" run_bounded 10 '
  . "$LIB"
  hvl_acquire holder
  trap "hvl_cancel_and_release TERM 143" TERM
  HVL_PENDING_FILE="$(dirname "$HVL_LEASE_DIR")/.owner.active.tmp.$$"
  printf "pid=%s\n" "$$" > "$HVL_PENDING_FILE"
  kill -TERM $$
  sleep 5')"
[ "$status" = 143 ] || fail "the cancelled owner did not exit 143 (status $status): $(cat "$tmp/out")"
[ ! -e "$s6/active" ] || fail "a cancellation inside the owner rewrite left the lease behind: $(ls -A "$s6/active")"
[ -z "$(ls -A "$s6" | grep '^\.owner\.' || true)" ] || fail "a cancellation inside the owner rewrite left its staged file: $(ls -A "$s6")"
echo "ok 6: a cancellation that interrupts the owner rewrite still removes the whole lease"
