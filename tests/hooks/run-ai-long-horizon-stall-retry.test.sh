#!/usr/bin/env bash
# Follow-up to #1133 (mirrors verify-before-push-stall-retry.test.sh's fixture
# approach): run-ai-long-horizon.sh's own bounded, backed-off retry
# specifically for a STALL (exit 125), discovered while verifying #1122 hit
# the exact same host-contention stall this suite's own wrapper already
# retries around.

set -eu
unset CI HVL_CAPACITY_LANE HOST_VERIFICATION_FOREGROUND_BUDGET HOST_VERIFICATION_BACKGROUND_BUDGET HOST_VERIFICATION_LEASE_BUDGET || true

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUNNER="$ROOT/scripts/run-ai-long-horizon.sh"

[ -x "$RUNNER" ] || {
  echo "run-ai-long-horizon.sh is missing or not executable"
  exit 1
}

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
fake_bin="$tmpdir/bin"
command_log="$tmpdir/commands.log"
mkdir -p "$fake_bin" "$tmpdir/scripts"
cp "$RUNNER" "$tmpdir/scripts/run-ai-long-horizon.sh"
cp "$ROOT/scripts/run-under-host-lease.sh" "$tmpdir/scripts/run-under-host-lease.sh"
cp "$ROOT/scripts/host-verification-lease.sh" "$tmpdir/scripts/host-verification-lease.sh"
cp "$ROOT/scripts/run-campaign-games.mjs" "$tmpdir/scripts/run-campaign-games.mjs"
# One campaign and the short checks, played one after the other unless a scenario asks for lanes, so the exit-code
# sequences below stay in order.
suite_dir="$tmpdir/tests/simulation/long-horizon"
mkdir -p "$suite_dir/matrix"
: > "$suite_dir/matrix/lh-one.test.ts"
: > "$suite_dir/short.test.ts"
export AI_LONG_HORIZON_WORKERS=1
# CI has Node on the PATH and no mise.
if command -v node >/dev/null 2>&1; then
  real_node="$(node -p process.execPath)"
else
  real_node="$("$ROOT/scripts/run-with-mise.sh" node -p process.execPath)"
fi
export REAL_NODE="$real_node"
printf 'export default {};\n' > "$tmpdir/scripts/run-with-timeout.mjs"
# Bypass the real mise/PnP adapter entirely -- a plain passthrough, same role
# verify-before-push.sh's own --no-mise flag plays for its equivalent test.
cat > "$tmpdir/scripts/run-with-mise.sh" <<'EOF'
#!/bin/sh
exec "$@"
EOF
chmod +x "$tmpdir/scripts/run-with-mise.sh"
export HOST_VERIFICATION_LEASE_ROOT="$tmpdir/host-lease-root"

cat > "$fake_bin/node" <<'EOF'
#!/bin/sh
case "$1" in *run-campaign-games.mjs) exec "$REAL_NODE" "$@" ;; esac
shift
shift
shift
[ "$1" = "--" ] || exit 98
shift
exec "$@"
EOF

# Returns the Nth value from a space-separated exit-code sequence on the Nth
# call, holding the last value once exhausted -- same convention as
# verify-before-push-stall-retry.test.sh's fake yarn.
cat > "$fake_bin/yarn" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$COMMAND_LOG"
count=$(( $(cat "$CALL_COUNT_FILE" 2>/dev/null || echo 0) + 1 ))
echo "$count" > "$CALL_COUNT_FILE"
status=0
i=0
for s in ${STATUS_SEQUENCE:-0}; do
  i=$((i + 1))
  status="$s"
  [ "$i" -ge "$count" ] && break
done
exit "$status"
EOF

chmod +x "$fake_bin/node" "$fake_bin/yarn"

run_matrix() {
  # $1 = exit-code sequence, $2 = AI_LONG_HORIZON_STALL_MAX_RETRIES (default 2)
  rm -f "$command_log" "$tmpdir/call-count"
  set +e
  (
    cd "$tmpdir"
    PATH="$fake_bin:$PATH" \
      COMMAND_LOG="$command_log" \
      CALL_COUNT_FILE="$tmpdir/call-count" \
      STATUS_SEQUENCE="${1:-0}" \
      AI_LONG_HORIZON_STALL_MAX_RETRIES="${2:-2}" \
      AI_LONG_HORIZON_STALL_RETRY_BACKOFF_SECONDS=0 \
      bash scripts/run-ai-long-horizon.sh
  ) >"$tmpdir/stderr.log" 2>&1
  matrix_status=$?
  set -e
}

call_count() { cat "$tmpdir/call-count" 2>/dev/null || echo 0; }

# Scenario 1: stalls once, then the retry succeeds.
run_matrix "125 0 0 0"
[ "$matrix_status" -eq 0 ] || {
  echo "scenario 1: expected overall success after one retried stall, got $matrix_status"
  cat "$tmpdir/stderr.log"
  exit 1
}
[ "$(call_count)" -eq 4 ] || {
  echo "scenario 1: expected exactly 4 invocations (stalled campaign, short checks, its replay, the ratchet), got $(call_count)"
  exit 1
}
grep -q "stalled (attempt 1/3)" "$tmpdir/stderr.log" || {
  echo "scenario 1: missing the retry/backoff message naming the attempt count"
  cat "$tmpdir/stderr.log"
  exit 1
}
# Only the campaign that stalled is played again (#1934).
[ "$(grep -c 'lh-one.test.ts' "$command_log")" -eq 2 ] && [ "$(grep -c 'short.test.ts' "$command_log")" -eq 1 ] || {
  echo "scenario 1: the retry did not replay exactly the stalled campaign"
  cat "$command_log"
  exit 1
}

# Scenario 2: stalls on every attempt -- exhausts retries (default max 2 -> 3
# total attempts), fails with the ORIGINAL 125 preserved.
run_matrix "125 125 125"
[ "$matrix_status" -eq 125 ] || {
  echo "scenario 2: expected exit 125 preserved after exhausting retries, got $matrix_status"
  exit 1
}
[ "$(call_count)" -eq 6 ] || {
  echo "scenario 2: expected exactly 6 invocations (both jobs, 1 + 2 retries), got $(call_count)"
  exit 1
}

# Scenario 3: a plain timeout (124) must never retry.
run_matrix "124"
[ "$matrix_status" -eq 124 ] || {
  echo "scenario 3: expected exit 124 (plain timeout) to propagate unretried, got $matrix_status"
  exit 1
}
[ "$(call_count)" -eq 2 ] || {
  echo "scenario 3: a plain timeout (124) was retried -- it must fail immediately, got $(call_count) calls"
  exit 1
}

# A stall beside a real failure is a failure: nothing is replayed.
run_matrix "125 9"
[ "$matrix_status" -eq 9 ] && [ "$(call_count)" -eq 2 ] || {
  echo "scenario 3b: expected the real failure (9) after 2 invocations, got $matrix_status after $(call_count)"
  exit 1
}

# Scenario 4: a real failure must never retry either.
run_matrix "9"
[ "$matrix_status" -eq 9 ] || {
  echo "scenario 4: expected exit 9 (real failure) to propagate unretried, got $matrix_status"
  exit 1
}
[ "$(call_count)" -eq 2 ] || {
  echo "scenario 4: a real failure was retried -- it must fail immediately, got $(call_count) calls"
  exit 1
}

# Scenario 5: `yarn test:ai-long -- -t <name>` forwards a literal `--` (Yarn does
# not consume it). If the runner hands that `--` to Vitest, Vitest treats
# everything after it as positional file filters and silently drops the `-t`
# test-name filter, so the WHOLE matrix runs instead of the named scenario --
# the trap that made #1095's targeted repro take 15+ minutes. The runner must
# strip one leading `--` before forwarding.
rm -f "$command_log" "$tmpdir/call-count"
set +e
(
  cd "$tmpdir"
  PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$command_log" \
    CALL_COUNT_FILE="$tmpdir/call-count" \
    STATUS_SEQUENCE=0 \
    AI_LONG_HORIZON_STALL_RETRY_BACKOFF_SECONDS=0 \
    bash scripts/run-ai-long-horizon.sh -- -t lh-explorer-small
) >"$tmpdir/targeted.log" 2>&1
targeted_status=$?
set -e
[ "$targeted_status" -eq 0 ] || {
  echo "scenario 5: a targeted run exited $targeted_status"
  cat "$tmpdir/targeted.log"
  exit 1
}
grep -q -- '-t lh-explorer-small' "$command_log" || {
  echo "scenario 5: the -t scenario filter never reached vitest"
  cat "$command_log"
  exit 1
}
if grep -q -- ' -- -t ' "$command_log"; then
  echo "scenario 5: the leading -- was forwarded to vitest, disabling the -t filter"
  cat "$command_log"
  exit 1
fi

[ "$(call_count)" -eq 1 ] || {
  echo "scenario 5: a targeted run evaluated the ratchet over campaigns it did not play, got $(call_count) calls"
  exit 1
}

# Scenario 5b (#1934): the campaigns run in separate files, so no single one can judge the known-gap ratchet. A full run
# evaluates it from the saved artifacts afterwards, and a ratchet failure fails the run.
run_matrix "0 0 1"
[ "$matrix_status" -eq 1 ] || {
  echo "scenario 5b: a failing ratchet did not fail the run (exit $matrix_status)"
  exit 1
}
sed -n 3p "$command_log" | grep -q 'campaign-artifact-ratchet.test.ts' || {
  echo "scenario 5b: the last invocation is not the ratchet"
  cat "$command_log"
  exit 1
}
sed -n 1p "$command_log" | grep -q 'matrix/lh-one.test.ts' && sed -n 2p "$command_log" | grep -q 'long-horizon/short.test.ts' || {
  echo "scenario 5b: the campaign and the short checks are not jobs of their own"
  cat "$command_log"
  exit 1
}

# --- #1166 lock order / capacity-holding scenarios -------------------------
#
# The budget for this fixture resolves to dirname(HOST_VERIFICATION_LEASE_
# ROOT) = $tmpdir, so background slots live at $tmpdir/budget/slot-N and the
# foreground lane at $tmpdir/budget-foreground.
budget_dir="$tmpdir/budget"
held_slots() {
  # Prints one line per slot with a live owner file (lane=... value).
  for owner in "$budget_dir"/slot-*/owner "$tmpdir/budget-foreground"/slot-*/owner; do
    [ -f "$owner" ] || continue
    sed -n 's/^lane=//p' "$owner"
  done
}
slot_probe_log="$tmpdir/slot-probe.log"

# yarn records which lanes hold a slot while an attempt RUNS; the fake
# `sleep` records the same while the retry BACKOFF sleeps (backoff seconds is
# the sentinel 7; every other sleep -- the lease library's own wait polling --
# is passed to the real sleep). No wall-clock dependence: both probes run at
# exactly the moment they describe.
cat > "$fake_bin/yarn" <<'EOF'
#!/bin/sh
count=$(( $(cat "$CALL_COUNT_FILE" 2>/dev/null || echo 0) + 1 ))
echo "$count" > "$CALL_COUNT_FILE"
printf 'attempt %s:%s\n' "$count" "$(for o in "$BUDGET_DIR"/slot-*/owner "$FG_BUDGET_DIR"/slot-*/owner; do [ -f "$o" ] && sed -n 's/^lane=//p' "$o"; done | tr '\n' ' ')" >> "$SLOT_PROBE_LOG"
if [ -n "${HOLD_UNTIL_FILE:-}" ]; then
  while [ ! -f "$HOLD_UNTIL_FILE" ]; do /bin/sleep 0.1; done
fi
status=0
i=0
for s in ${STATUS_SEQUENCE:-0}; do
  i=$((i + 1))
  status="$s"
  [ "$i" -ge "$count" ] && break
done
exit "$status"
EOF
real_sleep="$(command -v sleep)"
cat > "$fake_bin/sleep" <<EOF
#!/bin/sh
if [ "\$1" = 7 ]; then
  printf 'backoff:%s\n' "\$(for o in "\$BUDGET_DIR"/slot-*/owner "\$FG_BUDGET_DIR"/slot-*/owner; do [ -f "\$o" ] && sed -n 's/^lane=//p' "\$o"; done | tr '\n' ' ')" >> "\$SLOT_PROBE_LOG"
  exit 0
fi
exec "$real_sleep" "\$@"
EOF
chmod +x "$fake_bin/yarn" "$fake_bin/sleep"

run_probe() {
  # $1 = exit-code sequence; extra env may be passed by the caller.
  (
    cd "$tmpdir"
    PATH="$fake_bin:$PATH" \
      CALL_COUNT_FILE="$tmpdir/call-count" \
      STATUS_SEQUENCE="$1" \
      BUDGET_DIR="$budget_dir" \
      FG_BUDGET_DIR="$tmpdir/budget-foreground" \
      SLOT_PROBE_LOG="$slot_probe_log" \
      AI_LONG_HORIZON_STALL_RETRY_BACKOFF_SECONDS=7 \
      bash scripts/run-ai-long-horizon.sh
  )
}

# Scenario 5: capacity is held (background lane only) while each attempt
# runs, and released for the retry backoff sleep in between. The last is the ratchet, inside the second attempt's slot.
rm -f "$slot_probe_log" "$tmpdir/call-count"
set +e
run_probe "125 0 0 0" >"$tmpdir/stderr.log" 2>&1
probe_status=$?
set -e
[ "$probe_status" -eq 0 ] || { echo "scenario 5: expected success after one stall, got $probe_status"; cat "$tmpdir/stderr.log"; exit 1; }
expected_probe="$(printf 'attempt 1:background \nattempt 2:background \nbackoff:\nattempt 3:background \nattempt 4:background ')"
[ "$(cat "$slot_probe_log")" = "$expected_probe" ] || {
  echo "scenario 5: ai-long must hold exactly one BACKGROUND slot per running attempt and none while backing off; probes were:"
  cat "$slot_probe_log"
  exit 1
}
[ -z "$(held_slots)" ] || { echo "scenario 5: a capacity slot leaked after the run finished"; exit 1; }

# Scenario 6: an accidental second ai-long request waits on the ai-long
# mutex WITHOUT holding any host capacity, and still runs only after the first
# finishes (at most one ai-long workload at a time).
rm -f "$slot_probe_log" "$tmpdir/call-count" "$tmpdir/release-first"
( HOLD_UNTIL_FILE="$tmpdir/release-first" run_probe "0" ) >"$tmpdir/first.log" 2>&1 &
first_pid=$!
attempts=0
until [ -f "$tmpdir/call-count" ]; do
  attempts=$((attempts + 1)); [ "$attempts" -lt 100 ] || { echo "scenario 6: first ai-long never started"; exit 1; }
  "$real_sleep" 0.1
done
( run_probe "0" ) >"$tmpdir/second.log" 2>&1 &
second_pid=$!
attempts=0
until [ -n "$(ls "$tmpdir/ai-long-horizon-lease/waiting" 2>/dev/null)" ]; do
  attempts=$((attempts + 1)); [ "$attempts" -lt 100 ] || { echo "scenario 6: second ai-long never queued on the ai-long mutex"; cat "$tmpdir/second.log"; exit 1; }
  "$real_sleep" 0.1
done
[ "$(held_slots | wc -l | tr -d ' ')" -eq 1 ] || {
  echo "scenario 6: while the second ai-long waits for the mutex, only the first should hold capacity; held: $(held_slots | tr '\n' ' ')"
  exit 1
}
[ "$(cat "$tmpdir/call-count")" -eq 1 ] || { echo "scenario 6: two ai-long workloads ran concurrently"; exit 1; }
touch "$tmpdir/release-first"
wait "$first_pid" || { echo "scenario 6: first ai-long failed"; cat "$tmpdir/first.log"; exit 1; }
wait "$second_pid" || { echo "scenario 6: second ai-long failed"; cat "$tmpdir/second.log"; exit 1; }
# Each run plays the campaign and the short checks, then evaluates the ratchet.
[ "$(cat "$tmpdir/call-count")" -eq 6 ] || { echo "scenario 6: second ai-long never ran after the first released"; exit 1; }
[ -z "$(held_slots)" ] || { echo "scenario 6: a capacity slot leaked"; exit 1; }

# Scenario 7 (#1934): games overlap, each marked as a campaign game for the scheduler, and a cancelled run stops them.
: > "$suite_dir/matrix/lh-two.test.ts"
cat > "$fake_bin/yarn" <<'EOF'
#!/bin/sh
printf '%s\n' "${VERIFICATION_CALLER:-none}" >> "$STARTED_LOG"
# Ends on its own when the fixture is gone, so a failed scenario strands nothing.
while [ ! -f "$HOLD_UNTIL_FILE" ] && [ -d "$BUDGET_DIR" ]; do /bin/sleep 0.1; done
EOF
started_log="$tmpdir/started.log"
export STARTED_LOG="$started_log" HOLD_UNTIL_FILE="$tmpdir/release-games"
export AI_LONG_HORIZON_WORKERS=3
games_started() {
  attempts=0
  until [ "$(grep -c . "$started_log" 2>/dev/null)" = 3 ]; do
    attempts=$((attempts + 1)); [ "$attempts" -lt 100 ] || { echo "scenario 7: three games never overlapped"; cat "$tmpdir/games.log"; exit 1; }
    "$real_sleep" 0.1
  done
}
run_probe 0 >"$tmpdir/games.log" 2>&1 &
games_pid=$!
games_started
[ "$(sort -u "$started_log")" = 'ai-long-game' ] || { echo "scenario 7: a game is not marked for the scheduler"; cat "$started_log"; exit 1; }
touch "$HOLD_UNTIL_FILE"
wait "$games_pid" || { echo "scenario 7: overlapping games failed"; cat "$tmpdir/games.log"; exit 1; }

rm -f "$HOLD_UNTIL_FILE" "$started_log"
(
  cd "$tmpdir"
  PATH="$fake_bin:$PATH" BUDGET_DIR="$budget_dir" exec bash scripts/run-ai-long-horizon.sh
) >"$tmpdir/games.log" 2>&1 &
games_pid=$!
games_started
kill -TERM "$games_pid"
cancelled_status=0
wait "$games_pid" || cancelled_status=$?
[ "$cancelled_status" -eq 143 ] || { echo "scenario 7: a cancelled run exited $cancelled_status, not 143"; exit 1; }
[ -z "$(held_slots)" ] || { echo "scenario 7: a cancelled run leaked a capacity slot"; exit 1; }

echo "all run-ai-long-horizon stall-retry scenarios passed"
