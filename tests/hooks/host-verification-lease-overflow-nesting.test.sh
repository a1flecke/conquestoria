#!/usr/bin/env bash
# Regression test: a foreground acquisition that overflows into a background
# slot must record its reentrancy under the BACKGROUND budget domain too.
#
# The push gate runs `test:regular` on the foreground lane with
# HVL_ALLOW_BG_OVERFLOW=1, and that suite's descendants (the hook tests)
# acquire on the default background lane. When the gate held a background
# slot through overflow but recorded its depth only under the foreground
# domain, such a descendant did a real background acquisition and queued
# behind its own ancestor's slot: with a 1-slot background lane it waited
# forever.

set -eu
unset CI HOST_VERIFICATION_LEASE_DISABLE HVL_CAPACITY_LANE HVL_ALLOW_BG_OVERFLOW HVL_BUDGET_LANE \
  HOST_VERIFICATION_FOREGROUND_BUDGET HOST_VERIFICATION_BACKGROUND_BUDGET HOST_VERIFICATION_LEASE_BUDGET \
  DURABLE_FAILURE_KIND_FILE DURABLE_JOB_PID_FILE || true
for v in $(env | sed -n 's/^\(HVL_BUDGET_DEPTH_[^=]*\)=.*/\1/p'); do unset "$v"; done

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$ROOT/scripts/host-verification-lease.sh"

tmp="$(mktemp -d)"
cleanup_pids=""
cleanup() {
  [ ! -f "$tmp/child.pid" ] || cleanup_pids="$cleanup_pids $(cat "$tmp/child.pid")"
  for p in $cleanup_pids; do kill "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

wait_for() {
  attempts=0
  while [ ! -e "$1" ]; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt "${2:-100}" ] || fail "timed out waiting for $1"
    sleep 0.1
  done
}

scope="$tmp/scope"
export HOST_VERIFICATION_LEASE_ROOT="$scope/push-verification-lease"
export HOST_VERIFICATION_FOREGROUND_BUDGET=1
export HOST_VERIFICATION_BACKGROUND_BUDGET=1
export LIB TMPD="$tmp"

# Holder: occupies the only foreground slot so the next push must overflow.
cat > "$tmp/fg-holder.sh" <<'EOF'
#!/bin/sh
set -eu
. "$LIB"
export HVL_CAPACITY_LANE=foreground
hvl_acquire_budget_slot fg-holder
: > "$TMPD/fg-ready"
while [ ! -e "$TMPD/fg-release" ]; do sleep 0.1; done
hvl_release_budget_slot
EOF

# Push: overflows into the only background slot, then runs descendants that
# acquire on the default (background) lane while it holds that slot, and
# again after releasing it.
cat > "$tmp/push.sh" <<'EOF'
#!/bin/sh
set -eu
. "$LIB"
export HVL_CAPACITY_LANE=foreground
export HVL_ALLOW_BG_OVERFLOW=1
hvl_acquire_budget_slot push
case "$hvl_budget_marker" in
  "$TMPD"/scope/budget/slot-*) ;;
  *) echo "push did not overflow into a background slot: $hvl_budget_marker" >&2; exit 3 ;;
esac
sh -c 'echo $$ > "$TMPD/child.pid"; . "$LIB"; hvl_acquire_budget_slot child
  printf "%s\n" "$HVL_BUDGET_NESTED" > "$TMPD/child.nested"; hvl_release_budget_slot'
[ -e "$TMPD/scope/budget/slot-0/owner" ] || { echo "nested child release freed the overflow slot" >&2; exit 4; }
hvl_release_budget_slot
[ ! -e "$TMPD/scope/budget/slot-0/owner" ] || { echo "push release left the overflow slot held" >&2; exit 5; }
sh -c '. "$LIB"; hvl_acquire_budget_slot after
  printf "%s\n" "$HVL_BUDGET_NESTED" > "$TMPD/after.nested"; hvl_release_budget_slot'
: > "$TMPD/push-done"
EOF

sh "$tmp/fg-holder.sh" >"$tmp/fg.out" 2>&1 &
cleanup_pids="$cleanup_pids $!"
wait_for "$tmp/fg-ready"

sh "$tmp/push.sh" >"$tmp/push.out" 2>&1 &
p_push=$!
cleanup_pids="$cleanup_pids $p_push"

# A nested acquisition returns at once; 15 s is far past any real admission.
attempts=0
while [ ! -e "$tmp/push-done" ] && kill -0 "$p_push" 2>/dev/null; do
  attempts=$((attempts + 1))
  [ "$attempts" -lt 150 ] || { cat "$tmp/push.out" >&2; fail "a descendant of an overflowed push queued behind its own ancestor's background slot"; }
  sleep 0.1
done
push_status=0
wait "$p_push" || push_status=$?
[ "$push_status" -eq 0 ] || { cat "$tmp/push.out" >&2; fail "push script exited $push_status"; }

[ "$(cat "$tmp/child.nested")" = 1 ] \
  || fail "descendant of an overflowed push was not treated as nested in the background lane"
echo "ok 1: a descendant of an overflowed push nests in the background lane instead of queueing"

[ "$(cat "$tmp/after.nested")" = 0 ] \
  || fail "background-lane nesting outlived the overflowed push's release"
echo "ok 2: releasing the overflowed push clears its background-lane nesting"

: > "$tmp/fg-release"
