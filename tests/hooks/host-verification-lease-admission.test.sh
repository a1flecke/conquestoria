#!/usr/bin/env bash
# Pause the queue head at explicit protocol boundaries and check that a newcomer
# cannot claim ahead of it. The fixtures never wait for the real grace to expire.
set -eu
unset CI HOST_VERIFICATION_LEASE_DISABLE HVL_CAPACITY_LANE HVL_ALLOW_BG_OVERFLOW
export HOST_VERIFICATION_BACKGROUND_BUDGET=1 HVL_FIFO_HEAD_GRACE_SECONDS=-1

root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
children=""
cleanup() {
  for pid in $children; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

wait_for() {
  for ((attempt = 0; attempt < 300; attempt++)); do
    if [ -e "$1" ] || [ -e "${2:-/nonexistent}" ]; then return 0; fi
    sleep 0.1
  done
  echo "timed out waiting for $1 ${2:-}" >&2
  return 1
}

# As in the cancellation test, intercept the real owner primitive; the queue,
# filesystem publication and acquisition paths remain real.
sed 's/^hvl_owner_claim()/hvl_owner_claim_real()/' "$root/scripts/host-verification-lease.sh" > "$tmp/library"
cat > "$tmp/worker" <<'EOF'
set -eu
. "$LIB"

pause_until() {
  while [ ! -e "$1" ]; do command sleep 0.1; done
}

hvl_owner_claim() {
  if [ "$ROLE:$PAUSE" = head:claim ] && [ ! -e "$1" ]; then
    : > "$CASE/head-paused"
    pause_until "$CASE/resume-head"
  fi
  if [ "$ROLE:$PAUSE" = newcomer:release ] && [ -e "$1" ]; then
    : > "$CASE/release-holder"
    while [ -e "$1" ]; do command sleep 0.1; done
  fi
  hvl_owner_claim_real "$@"
}

sleep() {
  case "$ROLE:$PAUSE" in
    head:queue | head:release)
      : > "$CASE/head-paused"
      pause_until "$CASE/resume-head"
      ;;
    newcomer:*)
      : > "$CASE/newcomer-waiting"
      pause_until "$CASE/resume-newcomer"
      ;;
  esac
  command sleep "$@"
}

if [ "$MODE" = slot ]; then
  hvl_acquire_budget_slot "$ROLE"
else
  hvl_acquire "$ROLE"
fi
: > "$CASE/$ROLE-won"
if [ "$ROLE" = holder ]; then pause_until "$CASE/release-holder"; fi
if [ "$MODE" = slot ]; then hvl_release_budget_slot; else hvl_release; fi
EOF

start_worker() {
  LIB="$tmp/library" MODE="$mode" PAUSE="$pause" CASE="$case_dir" ROLE="$1" \
    HOST_VERIFICATION_LEASE_ROOT="$case_dir/lease" sh "$tmp/worker" > "$case_dir/$1.log" 2>&1 &
  worker_pid=$!
  children="$children $worker_pid"
}

check_admission() {
  mode="$1"
  pause="$2"
  case_dir="$tmp/$mode-$pause"
  mkdir "$case_dir"
  start_worker holder
  holder="$worker_pid"
  wait_for "$case_dir/holder-won" || return 1
  start_worker head
  head="$worker_pid"
  waiting_dir="$case_dir/lease/waiting"
  if [ "$mode" = slot ]; then waiting_dir="$case_dir/budget/waiting"; fi
  wait_for "$waiting_dir/$head" || return 1
  if [ "$pause" != claim ]; then wait_for "$case_dir/head-paused" || return 1; fi
  if [ "$pause" != release ]; then
    : > "$case_dir/release-holder"
    wait "$holder" || return 1
  fi
  wait_for "$case_dir/head-paused" || return 1

  start_worker newcomer
  newcomer="$worker_pid"
  wait_for "$case_dir/newcomer-waiting" "$case_dir/newcomer-won" || return 1
  result=0
  if [ -e "$case_dir/newcomer-won" ]; then
    echo "$mode/$pause: newcomer acquired before the paused queue head" >&2
    result=1
  fi
  if [ "$pause" = release ]; then
    : > "$case_dir/release-holder"
    wait "$holder" || return 1
  fi
  : > "$case_dir/resume-head"
  wait_for "$case_dir/head-won" || return 1
  wait "$head" || return 1
  : > "$case_dir/resume-newcomer"
  wait_for "$case_dir/newcomer-won" || return 1
  wait "$newcomer" || return 1
  children=""
  return "$result"
}

failed=0
for mode in mutex slot; do
  for pause in queue claim release; do
    check_admission "$mode" "$pause" || failed=1
  done
done
[ "$failed" -eq 0 ]
echo 'host verification admits the queue head before newcomers in both lease paths'
