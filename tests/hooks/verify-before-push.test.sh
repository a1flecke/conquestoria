#!/usr/bin/env bash
# Functional orchestration tests for the canonical push verifier.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
VERIFIER="$ROOT/scripts/verify-before-push.sh"
unset VERIFY_TEST_TIMEOUT_SECONDS VERIFY_BUILD_TIMEOUT_SECONDS VERIFY_DEADLINE_EPOCH || true

[ -x "$VERIFIER" ] || {
  echo "canonical push verifier is missing or not executable"
  exit 1
}

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
fake_bin="$tmpdir/bin"
command_log="$tmpdir/commands.log"
mkdir -p "$fake_bin" "$tmpdir/scripts"
cp "$VERIFIER" "$tmpdir/scripts/verify-before-push.sh"
cp "$ROOT/scripts/host-verification-lease.sh" "$tmpdir/scripts/host-verification-lease.sh"
printf 'export default {};\n' > "$tmpdir/scripts/run-with-timeout.mjs"
# Isolate the host-wide verification lease from the real one for this
# machine (Phase 6 testability): verify-before-push.sh now acquires it
# around its test+build phases.
export HOST_VERIFICATION_LEASE_ROOT="$tmpdir/host-lease-root"

cat > "$fake_bin/node" <<'EOF'
#!/bin/sh
# run-with-timeout.mjs <runner> <seconds> <label> -- cmd...; record "<label> <seconds>" for the ceiling test below
[ -z "${VERIFY_TIMEOUT_LOG:-}" ] || printf '%s|%s\n' "$3" "$2" >> "$VERIFY_TIMEOUT_LOG"
shift
shift
shift
[ "$1" = "--" ] || exit 98
shift
exec "$@"
EOF

cat > "$fake_bin/yarn" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$VERIFY_COMMAND_LOG"
printf '%s\n' "${VERIFY_DEADLINE_EPOCH:-none}" > "$VERIFY_COMMAND_LOG.deadline"
if [ -n "${VERIFY_SLOT_LOG:-}" ]; then
  # What the phase sees: the slot owners in both lanes, and the inherited reentrancy depth its own acquisition nests on.
  # Only this scope's counter: the suite itself may run inside an ancestor's real slot (verify-pr), whose counter is
  # inherited too but keyed to another scope.
  printf '%s fg=%s bg=%s depth=%s\n' "$1" "$(ls "$VERIFY_SCOPE/budget-foreground" 2>/dev/null | grep -c '^slot-')" \
    "$(ls "$VERIFY_SCOPE/budget" 2>/dev/null | grep -c '^slot-')" \
    "$(eval "printf '%s' \"\${$VERIFY_SCOPE_DEPTH_VAR:-}\"")" >> "$VERIFY_SLOT_LOG"
fi
case "${1:-}" in
  test|test:regular) exit "${VERIFY_TEST_STATUS:-0}" ;;
  build) exit "${VERIFY_BUILD_STATUS:-0}" ;;
esac
exit 97
EOF

# FAKE_CLOCK_FILE makes `date +%s` read a clock the scenario controls (the deadline ceiling below); every other use is
# the real date.
cat > "$fake_bin/date" <<'EOF'
#!/bin/sh
if [ -n "${FAKE_CLOCK_FILE:-}" ] && [ "$*" = '+%s' ]; then
  cat "$FAKE_CLOCK_FILE"
  exit 0
fi
exec /bin/date "$@"
EOF

chmod +x "$fake_bin/node" "$fake_bin/yarn" "$fake_bin/date"

run_verifier() {
  rm -f "$command_log"
  set +e
  (
    cd "$tmpdir"
    PATH="$fake_bin:$PATH" \
      VERIFY_COMMAND_LOG="$command_log" \
      VERIFY_TEST_STATUS="${1:-0}" \
      VERIFY_BUILD_STATUS="${2:-0}" \
      sh scripts/verify-before-push.sh --no-mise
  ) >/dev/null 2>&1
  verifier_status=$?
  set -e
}

# #1166: the phase ceilings are runaway guards (the stall watchdog catches hangs), wide enough that a healthy
# run under permitted contention is never failed for being slow; both stay env-overridable.
timeout_log="$tmpdir/timeouts.log"
rm -f "$timeout_log"
(
  cd "$tmpdir"
  PATH="$fake_bin:$PATH" VERIFY_COMMAND_LOG="$tmpdir/ceiling-commands.log" VERIFY_TIMEOUT_LOG="$timeout_log" \
    sh scripts/verify-before-push.sh --no-mise
) >/dev/null 2>&1
[ "$(grep '^test suite|' "$timeout_log" | cut -d'|' -f2)" = "1200" ] || { echo "default test-phase ceiling is not 1200s: $(cat "$timeout_log")"; exit 1; }
[ "$(grep '^production build|' "$timeout_log" | cut -d'|' -f2)" = "600" ] || { echo "default build-phase ceiling is not 600s: $(cat "$timeout_log")"; exit 1; }
rm -f "$timeout_log"
(
  cd "$tmpdir"
  PATH="$fake_bin:$PATH" VERIFY_COMMAND_LOG="$tmpdir/ceiling-commands.log" VERIFY_TIMEOUT_LOG="$timeout_log" \
    VERIFY_TEST_TIMEOUT_SECONDS=17 VERIFY_BUILD_TIMEOUT_SECONDS=9 sh scripts/verify-before-push.sh --no-mise
) >/dev/null 2>&1
grep -q '^test suite|17$' "$timeout_log" && grep -q '^production build|9$' "$timeout_log" \
  || { echo "VERIFY_*_TIMEOUT_SECONDS overrides were not honoured: $(cat "$timeout_log")"; exit 1; }

run_verifier 0 0
[ "$verifier_status" -eq 0 ] || {
  echo "canonical verifier rejected passing test/build phases"
  exit 1
}
[ "$(sed -n '1p' "$command_log")" = "test" ] || {
  echo "canonical verifier did not run tests first"
  exit 1
}
[ "$(sed -n '2p' "$command_log")" = "build" ] || {
  echo "canonical verifier did not run build second"
  exit 1
}
run_verifier 9 0
[ "$verifier_status" -eq 9 ] || {
  echo "canonical verifier did not propagate test failure: $verifier_status"
  exit 1
}
[ "$(wc -l < "$command_log" | tr -d ' ')" -eq 1 ] || {
  echo "canonical verifier ran build after tests failed"
  exit 1
}

run_regular_verifier() {
  rm -f "$command_log"
  set +e
  (
    cd "$tmpdir"
    PATH="$fake_bin:$PATH" \
      VERIFY_COMMAND_LOG="$command_log" \
      VERIFY_TEST_STATUS="${1:-0}" \
      VERIFY_BUILD_STATUS="${2:-0}" \
      sh scripts/verify-before-push.sh --no-mise --regular
  ) >/dev/null 2>&1
  verifier_status=$?
  set -e
}

run_regular_verifier 0 0
[ "$verifier_status" -eq 0 ] || {
  echo "canonical verifier --regular rejected passing test/build phases"
  exit 1
}
[ "$(sed -n '1p' "$command_log")" = "test:regular" ] || {
  echo "canonical verifier --regular did not run the regular test suite: got $(sed -n '1p' "$command_log")"
  exit 1
}
[ "$(sed -n '2p' "$command_log")" = "build" ] || {
  echo "canonical verifier --regular did not run build second"
  exit 1
}

# --- the test phase takes its capacity slot before the timed phase, outside run-with-timeout (queue time never counts
# against the runaway ceiling); the suite nests under it, the build is ungated, and nothing is left held afterwards ---
scope="$(cd "$tmpdir" && pwd)"
scope_depth_var="HVL_BUDGET_DEPTH_$(sh -c '. "$1"; hvl_env_key "$2"' _ "$ROOT/scripts/host-verification-lease.sh" "$scope")"
slot_log="$tmpdir/slots.log"
rm -f "$slot_log"
(
  cd "$tmpdir"
  env -u CI PATH="$fake_bin:$PATH" VERIFY_COMMAND_LOG="$tmpdir/slot-commands.log" VERIFY_SLOT_LOG="$slot_log" \
    VERIFY_SCOPE="$scope" VERIFY_SCOPE_DEPTH_VAR="$scope_depth_var" sh scripts/verify-before-push.sh --no-mise --regular
) >/dev/null 2>&1 || { echo "the verifier failed while holding capacity"; exit 1; }
grep -Fxq 'test:regular fg=1 bg=0 depth=1' "$slot_log" \
  || { echo "the test phase did not run inside a foreground slot it nests under: $(cat "$slot_log")"; exit 1; }
grep -Fxq 'build fg=0 bg=0 depth=' "$slot_log" \
  || { echo "the build ran while still holding capacity: $(cat "$slot_log")"; exit 1; }
[ -z "$(ls "$scope/budget-foreground" 2>/dev/null | grep '^slot-')" ] \
  || { echo "the verifier left its foreground slot held"; exit 1; }

# --- a caller deadline (the push-gate hook's) makes the gate fail CLOSED, never run past it ---
deadline_run() {
  rm -f "$command_log" "$timeout_log"
  set +e
  (
    cd "$tmpdir"
    env -u CI PATH="$fake_bin:$PATH" VERIFY_COMMAND_LOG="$command_log" VERIFY_TIMEOUT_LOG="$timeout_log" \
      VERIFY_DEADLINE_EPOCH="$1" HOST_VERIFICATION_FOREGROUND_BUDGET=1 HOST_VERIFICATION_BACKGROUND_BUDGET=1 \
      sh scripts/verify-before-push.sh --no-mise --regular
  ) >"$tmpdir/deadline.out" 2>&1
  verifier_status=$?
  set -e
}
deadline_run "$(( $(date +%s) - 1 ))"
[ "$verifier_status" -eq 124 ] && [ ! -s "$command_log" ] \
  || { echo "an expired deadline did not fail closed before running anything (status $verifier_status)"; exit 1; }
# The gate reads a clock this scenario holds still, so the time left is exactly what the deadline says. (It used to read
# the real clock and accept 91-100 seconds left, which a loaded host could fall below.)
fake_clock="$tmpdir/fake-clock"
printf '%s\n' 1800000000 > "$fake_clock"
FAKE_CLOCK_FILE="$fake_clock" deadline_run 1800000100
[ "$verifier_status" -eq 0 ] || { cat "$tmpdir/deadline.out"; echo "a generous deadline failed the gate"; exit 1; }
[ "$(cat "$command_log.deadline")" = none ] \
  || { echo "the gate passed its deadline on to the phases it runs"; exit 1; }
test_ceiling="$(grep '^test suite|' "$timeout_log" | cut -d'|' -f2)"
[ "$test_ceiling" = 100 ] \
  || { echo "the test-phase ceiling was not clamped to the time left before the deadline: $(cat "$timeout_log")"; exit 1; }

# Queued behind full capacity, the gate gives up at the deadline instead of waiting past it.
holder="$tmpdir/holder.sh"
cat > "$holder" <<EOF
#!/bin/sh
. "$tmpdir/scripts/host-verification-lease.sh"
HVL_CAPACITY_LANE="\$1"
hvl_acquire_budget_slot holder
: > "\$2"
while [ ! -e "$tmpdir/holders-release" ]; do sleep 0.1; done
hvl_release_budget_slot
EOF
rm -f "$tmpdir/holders-release"
for lane in foreground background; do
  env -u CI HOST_VERIFICATION_FOREGROUND_BUDGET=1 HOST_VERIFICATION_BACKGROUND_BUDGET=1 sh "$holder" "$lane" "$tmpdir/held-$lane" 2>/dev/null &
  attempts=0
  until [ -e "$tmpdir/held-$lane" ]; do
    attempts=$((attempts + 1)); [ "$attempts" -lt 100 ] || { echo "the $lane holder never acquired"; exit 1; }
    sleep 0.1
  done
done
# A gate that waited past its deadline would queue until the holders let go. They let go after 60 seconds at the latest,
# so such a gate then runs its phases (and leaves a command log) instead of hanging the test; one that gives up at its
# deadline returns first with nothing run. This says nothing about how long the give-up took (it used to require under
# 10 wall-clock seconds, which a loaded host could exceed).
(
  ticks=0
  while [ "$ticks" -lt 600 ] && [ ! -e "$tmpdir/holders-release" ] && [ -d "$tmpdir" ]; do
    sleep 0.1; ticks=$((ticks + 1))
  done
  [ ! -d "$tmpdir" ] || : > "$tmpdir/holders-release"
) &
now="$(date +%s)"
deadline_run "$(( ${now:-0} + 3 ))"
: > "$tmpdir/holders-release"
wait
[ "$verifier_status" -eq 124 ] && [ ! -s "$command_log" ] \
  || { cat "$tmpdir/deadline.out"; echo "a gate queued past its deadline did not fail closed at it (status $verifier_status)"; exit 1; }
[ -z "$(ls "$scope/budget-foreground/waiting" 2>/dev/null)" ] \
  || { echo "the abandoned wait left a waiting record"; exit 1; }
