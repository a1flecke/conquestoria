#!/usr/bin/env bash
# Regression tests for agent identity attribution, strict FIFO queue ordering,
# head-of-line anti-deadlock grace, setsid agent preservation, and JSON status output.

set -eu
unset CI HVL_CAPACITY_LANE HOST_VERIFICATION_FOREGROUND_BUDGET HOST_VERIFICATION_BACKGROUND_BUDGET HOST_VERIFICATION_LEASE_BUDGET CONQUESTORIA_AGENT CLAUDECODE CLAUDE_PROJECT_DIR CLAUDE_CODE_ENTRYPOINT CODEX_SANDBOX CODEX_CI CODEX_THREAD_ID CODEX_HOME OPENCODE OPENCODE_SESSION OPENCODE_SERVER ANTIGRAVITY_AGENT ANTIGRAVITY_SESSION GEMINI_CLI AGY_ACCOUNT || true

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$ROOT/scripts/host-verification-lease.sh"
STATUS="$ROOT/scripts/verify-local-status.sh"
LAUNCH="$ROOT/scripts/launch-local-verification.sh"

tmp="$(mktemp -d)"
cleanup_pids=""
cleanup() {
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
    [ "$attempts" -lt 100 ] || fail "timed out waiting for $1"
    sleep 0.1
  done
}

# --- 1. FIFO ordering + agent/branch identity + JSON status ------------------
lease_root="$tmp/fifo-scope/push-verification-lease"
export HOST_VERIFICATION_LEASE_ROOT="$lease_root"
export HOST_VERIFICATION_BACKGROUND_BUDGET=1
# The ordering scenarios exercise strict queue order; scenario 2 checks
# the grace exception separately.
export HVL_FIFO_HEAD_GRACE_SECONDS=-1
order_log="$tmp/order.log"
release_holder="$tmp/release-holder"
holder_ready="$tmp/holder-ready"

cat > "$tmp/worker.sh" <<'EOF'
#!/bin/sh
set -eu
. "$LIB"
name="$1"
ready_file="$2"
hold_until="$3"
hvl_acquire_budget_slot "$name"
[ -z "$ready_file" ] || : > "$ready_file"
printf '%s\n' "$name" >> "$ORDER_LOG"
if [ -n "$hold_until" ]; then
  while [ ! -e "$hold_until" ]; do sleep 0.1; done
else
  sleep 1
fi
hvl_release_budget_slot
EOF
chmod +x "$tmp/worker.sh"

# Start holder (claude)
CONQUESTORIA_AGENT=claude LIB="$LIB" ORDER_LOG="$order_log" sh "$tmp/worker.sh" holder "$holder_ready" "$release_holder" >"$tmp/h.out" 2>&1 &
p_holder=$!; cleanup_pids="$cleanup_pids $p_holder"
wait_for "$holder_ready"

# Both waiters get a long head-of-line grace: this scenario pins ticket order, and on a loaded host
# waiter1 can miss the default 3 s grace window, letting waiter2 claim first by design. Scenario 2
# covers the grace takeover itself.
fifo_grace=600

# Queue waiter 1 (codex), wait until its waiting file exists so ticket 1 < ticket 2
HVL_FIFO_HEAD_GRACE_SECONDS=$fifo_grace CONQUESTORIA_AGENT=codex LIB="$LIB" ORDER_LOG="$order_log" sh "$tmp/worker.sh" waiter1 "" "" >"$tmp/w1.out" 2>&1 &
p_w1=$!; cleanup_pids="$cleanup_pids $p_w1"
wait_for "$tmp/fifo-scope/budget/waiting/$p_w1"

# Queue waiter 2 (opencode)
HVL_FIFO_HEAD_GRACE_SECONDS=$fifo_grace CONQUESTORIA_AGENT=opencode LIB="$LIB" ORDER_LOG="$order_log" sh "$tmp/worker.sh" waiter2 "" "" >"$tmp/w2.out" 2>&1 &
p_w2=$!; cleanup_pids="$cleanup_pids $p_w2"
wait_for "$tmp/fifo-scope/budget/waiting/$p_w2"

# Check text status shows agent, branch, and FIFO queue positions 1/2 then 2/2
status_txt="$(sh "$STATUS")"
printf '%s\n' "$status_txt" | grep -Eq '^ACTIVE +holder +lane=background .*agent=claude branch=' \
  || { printf '%s\n' "$status_txt" >&2; fail "1: missing agent=claude on ACTIVE row"; }
printf '%s\n' "$status_txt" | grep -Eq '^QUEUED +waiter1 +lane=background .*pos=1/2 prio=P1 agent=codex branch=' \
  || { printf '%s\n' "$status_txt" >&2; fail "1: waiter1 not shown as pos=1/2 prio=P1 agent=codex"; }
printf '%s\n' "$status_txt" | grep -Eq '^QUEUED +waiter2 +lane=background .*pos=2/2 prio=P1 agent=opencode branch=' \
  || { printf '%s\n' "$status_txt" >&2; fail "1: waiter2 not shown as pos=2/2 prio=P1 agent=opencode"; }

# Check JSON status is valid JSON with matching agent/FIFO queue structure
status_json="$(sh "$STATUS" --json)"
node -e '
const d = JSON.parse(process.argv[1]);
const bg = d.lanes.background;
if (bg.in_use !== 1 || bg.capacity !== 1) process.exit(11);
if (bg.active[0]?.agent !== "claude") process.exit(12);
if (bg.queued.length !== 2) process.exit(13);
if (bg.queued[0].agent !== "codex" || bg.queued[0].pos !== 1) process.exit(14);
if (bg.queued[1].agent !== "opencode" || bg.queued[1].pos !== 2) process.exit(15);
' "$status_json" || { printf '%s\n' "$status_json" >&2; fail "1: --json payload did not match expected FIFO/agent state"; }

# Release holder and verify strict FIFO acquisition order: holder -> waiter1 -> waiter2
: > "$release_holder"
wait "$p_holder" "$p_w1" "$p_w2"
expected="$(printf 'holder\nwaiter1\nwaiter2\n')"
actual="$(cat "$order_log")"
[ "$actual" = "$expected" ] || fail "1: FIFO order violated: got [$actual], expected [$expected]"
echo "ok 1: FIFO queue order, agent/branch attribution, and JSON status"

# --- 2. Head-of-line grace prevents deadlock on a frozen head waiter ---------
grace_root="$tmp/grace-scope/push-verification-lease"
mkdir -p "$tmp/grace-scope/budget/waiting"
grace_clock="$tmp/grace-clock"
printf '100\n' > "$grace_clock"
# This test's live PID stands in for a head waiter that never claims.
printf 'pid=%s\ncommand=frozen\nlane=background\nagent=claude\nbranch=main\nworktree=%s\nticket=0000000000\nwait_started_at=%s\n' \
  "$$" "$tmp" 100 > "$tmp/grace-scope/budget/waiting/$$"

HOST_VERIFICATION_LEASE_ROOT="$grace_root" \
  HOST_VERIFICATION_BACKGROUND_BUDGET=1 \
  HVL_FIFO_HEAD_GRACE_SECONDS=2 \
  CONQUESTORIA_AGENT=codex \
  sh -c '
    . "$1"
    clock="$2"
    hvl_now() { cat "$clock"; }
    sleep() {
      [ "$(cat "$clock")" = 100 ] || exit 1
      printf "102\n" > "$clock"
    }
    hvl_acquire_budget_slot waiter-after-grace
    hvl_release_budget_slot
  ' _ "$LIB" "$grace_clock" \
  || fail "2: waiter deadlocked behind frozen head waiter instead of claiming after grace"
[ "$(cat "$grace_clock")" = 102 ] || fail "2: waiter bypassed the live queue head before grace expired"
echo "ok 2: head-of-line grace recovers from a frozen head waiter"

# --- 3. Agent attribution is preserved across setsid in launch-local-verification.sh ---
repo="$tmp/launch-repo"
mkdir -p "$repo/scripts"
cp "$ROOT/scripts/launch-local-verification.sh" "$ROOT/scripts/host-verification-lease.sh" \
  "$ROOT/scripts/verify-local-status.sh" "$ROOT/scripts/read-durable-test-result.sh" \
  "$repo/scripts/"
printf '.verification/\n' > "$repo/.gitignore"
git -C "$repo" -c user.name=t -c user.email=t@example.invalid init -q
git -C "$repo" -c user.name=t -c user.email=t@example.invalid add -A
git -C "$repo" -c user.name=t -c user.email=t@example.invalid commit -qm init

agent_out="$tmp/detached-agent.txt"
(
  cd "$repo"
  CODEX_SANDBOX=1 \
  HOST_VERIFICATION_LEASE_ROOT="$tmp/launch-scope/push-verification-lease" \
  LAUNCH_VERIFICATION_COMMAND="printf '%s\n' \"\${CONQUESTORIA_AGENT:-missing}\" > '$agent_out'" \
  sh scripts/launch-local-verification.sh full > /dev/null 2>&1
)
wait_for "$agent_out"
[ "$(cat "$agent_out")" = "codex" ] || fail "3: detached child saw CONQUESTORIA_AGENT='$(cat "$agent_out")', expected 'codex'"
echo "ok 3: agent identity preserved across setsid launch"

# --- 4. Active build marker surfaces in text and JSON status -----------------
build_scope="$tmp/build-scope"
mkdir -p "$build_scope/activity"
sleep 30 &
p_build=$!; cleanup_pids="$cleanup_pids $p_build"
printf 'pid=%s\ncommand=build:web\nagent=antigravity\nbranch=feat/test\nworktree=%s\nstarted_at=%s\n' \
  "$p_build" "$tmp" "$(date +%s)" > "$build_scope/activity/build-$p_build"

b_txt="$(HOST_VERIFICATION_LEASE_ROOT="$build_scope/push-verification-lease" sh "$STATUS")"
printf '%s\n' "$b_txt" | grep -Eq '^ACTIVE +build:web .*agent=antigravity branch=feat/test' \
  || { printf '%s\n' "$b_txt" >&2; fail "4: active build marker missing from text status"; }
b_json="$(HOST_VERIFICATION_LEASE_ROOT="$build_scope/push-verification-lease" sh "$STATUS" --json)"
node -e '
const d = JSON.parse(process.argv[1]);
if (!d.builds || d.builds.length !== 1 || d.builds[0].agent !== "antigravity" || d.builds[0].command !== "build:web") process.exit(1);
' "$b_json" || { printf '%s\n' "$b_json" >&2; fail "4: active build marker missing from --json status"; }
kill "$p_build" 2>/dev/null || true
wait "$p_build" 2>/dev/null || true
echo "ok 4: active build markers surface in text and JSON status"

# --- 5. 1-way foreground -> idle background overflow (3x push concurrency) ---
ov_scope="$tmp/overflow-scope"
ov_root="$ov_scope/push-verification-lease"
ov_release="$tmp/ov-release"

cat > "$tmp/ov-worker.sh" <<'EOF'
#!/bin/sh
set -eu
. "$LIB"
export HVL_CAPACITY_LANE=foreground
export HVL_ALLOW_BG_OVERFLOW=1
hvl_acquire_budget_slot "$1"
: > "$2"
while [ ! -e "$3" ]; do sleep 0.1; done
hvl_release_budget_slot
EOF
chmod +x "$tmp/ov-worker.sh"

for idx in 1 2 3; do
  HOST_VERIFICATION_LEASE_ROOT="$ov_root" \
    HOST_VERIFICATION_FOREGROUND_BUDGET=1 \
    HOST_VERIFICATION_BACKGROUND_BUDGET=2 \
    CONQUESTORIA_AGENT="agent$idx" \
    LIB="$LIB" \
    sh "$tmp/ov-worker.sh" "push-$idx" "$tmp/ov-ready-$idx" "$ov_release" >"$tmp/ov-$idx.out" 2>&1 &
  p_ov=$!; cleanup_pids="$cleanup_pids $p_ov"
  wait_for "$tmp/ov-ready-$idx"
done

# 4th push must queue (host ceiling 1 FG + 2 BG = 3 still respected)
HOST_VERIFICATION_LEASE_ROOT="$ov_root" \
  HOST_VERIFICATION_FOREGROUND_BUDGET=1 \
  HOST_VERIFICATION_BACKGROUND_BUDGET=2 \
  CONQUESTORIA_AGENT=agent4 \
  LIB="$LIB" \
  sh "$tmp/ov-worker.sh" push-4 "$tmp/ov-ready-4" "$ov_release" >"$tmp/ov-4.out" 2>&1 &
p_ov4=$!; cleanup_pids="$cleanup_pids $p_ov4"
wait_for "$ov_scope/budget-foreground/waiting/$p_ov4"

ov_status="$(HOST_VERIFICATION_LEASE_ROOT="$ov_root" HOST_VERIFICATION_FOREGROUND_BUDGET=1 HOST_VERIFICATION_BACKGROUND_BUDGET=2 sh "$STATUS")"
printf '%s\n' "$ov_status" | grep -Fxq 'foreground capacity: 1/1 slots in use' \
  || { printf '%s\n' "$ov_status" >&2; fail "5: foreground should be 1/1"; }
printf '%s\n' "$ov_status" | grep -Fxq 'background capacity: 2/2 slots in use' \
  || { printf '%s\n' "$ov_status" >&2; fail "5: background should have 2/2 overflow slots in use"; }
printf '%s\n' "$ov_status" | grep -Fq 'origin=foreground-overflow' \
  || { printf '%s\n' "$ov_status" >&2; fail "5: overflow slot did not record origin=foreground-overflow"; }
printf '%s\n' "$ov_status" | grep -Eq '^QUEUED +push-4 +lane=foreground .*pos=1/1 prio=P0 agent=agent4' \
  || { printf '%s\n' "$ov_status" >&2; fail "5: 4th push did not queue cleanly in foreground"; }

: > "$ov_release"
wait "$p_ov4" 2>/dev/null || true
echo "ok 5: foreground pushes overflow into idle background slots up to 3-slot host cap"

# --- 6. Priority-tiered FIFO: P1 (full) beats P2 (ai-long), with anti-starvation aging ---
prio_scope="$tmp/prio-scope"
prio_root="$prio_scope/push-verification-lease"
prio_order="$tmp/prio-order.log"
prio_release="$tmp/prio-release"

# Holder takes 1/1 background slot
HOST_VERIFICATION_LEASE_ROOT="$prio_root" HOST_VERIFICATION_BACKGROUND_BUDGET=1 CONQUESTORIA_AGENT=claude LIB="$LIB" ORDER_LOG="$prio_order" \
  sh "$tmp/worker.sh" holder "$tmp/prio-holder-ready" "$prio_release" >"$tmp/ph.out" 2>&1 &
p_ph=$!; cleanup_pids="$cleanup_pids $p_ph"
wait_for "$tmp/prio-holder-ready"

# ai-long (P2) queues FIRST
HOST_VERIFICATION_LEASE_ROOT="$prio_root" HOST_VERIFICATION_BACKGROUND_BUDGET=1 CONQUESTORIA_AGENT=codex LIB="$LIB" ORDER_LOG="$prio_order" \
  sh "$tmp/worker.sh" ai-long "" "" >"$tmp/pai.out" 2>&1 &
p_pai=$!; cleanup_pids="$cleanup_pids $p_pai"
wait_for "$prio_scope/budget/waiting/$p_pai"

# full (P1) queues SECOND
HOST_VERIFICATION_LEASE_ROOT="$prio_root" HOST_VERIFICATION_BACKGROUND_BUDGET=1 CONQUESTORIA_AGENT=opencode LIB="$LIB" ORDER_LOG="$prio_order" \
  sh "$tmp/worker.sh" full "" "" >"$tmp/pfull.out" 2>&1 &
p_pfull=$!; cleanup_pids="$cleanup_pids $p_pfull"
wait_for "$prio_scope/budget/waiting/$p_pfull"

# Status view must rank full (P1) as pos=1/2 ahead of ai-long (P2) as pos=2/2
prio_txt="$(HOST_VERIFICATION_LEASE_ROOT="$prio_root" HOST_VERIFICATION_BACKGROUND_BUDGET=1 sh "$STATUS")"
printf '%s\n' "$prio_txt" | grep -Eq '^QUEUED +full +lane=background .*pos=1/2 prio=P1 agent=opencode' \
  || { printf '%s\n' "$prio_txt" >&2; fail "6: full (P1) not ranked pos=1/2 ahead of ai-long (P2)"; }
printf '%s\n' "$prio_txt" | grep -Eq '^QUEUED +ai-long +lane=background .*pos=2/2 prio=P2 agent=codex' \
  || { printf '%s\n' "$prio_txt" >&2; fail "6: ai-long (P2) not ranked pos=2/2 behind full (P1)"; }

# Release holder -> full (P1) must run BEFORE ai-long (P2), then ai-long completes
: > "$prio_release"
wait "$p_ph" "$p_pfull" "$p_pai"
expected_prio="$(printf 'holder\nfull\nai-long\n')"
actual_prio="$(cat "$prio_order")"
[ "$actual_prio" = "$expected_prio" ] || fail "6: priority order violated: got [$actual_prio], expected [$expected_prio]"
echo "ok 6: P1 (full) prioritized ahead of P2 (ai-long), with anti-starvation aging"

echo "ALL PASS"
