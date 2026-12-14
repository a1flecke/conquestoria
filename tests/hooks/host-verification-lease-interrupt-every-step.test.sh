#!/usr/bin/env bash
# A signal at ANY step of taking a lock leaves nothing of this process behind (#1627 follow-up).
#
# "lease was left behind after the owner was cancelled" failed host-verification-lease.test.sh on a busy host twice in a
# row, after #1627 had already closed two earlier windows with that message. The remaining window: `hvl_owner_claim`
# published the owner with `ln stage owner` and then ran `rm stage`; a shell runs a pending trap between any two
# commands, so a TERM in between released the owner record but left the stage file inside the lock directory, the
# release's `rmdir` failed on it, and the directory stayed. #1627's own test checked only that the owner record was gone.
#
# Rather than force one known window, this test finds them all: PATH shims for every external command that writes or
# removes a lock file pause right AFTER their N-th call, the test signals the runner while it is paused, and the shell
# runs its trap exactly at that boundary. N goes from 1 until the job itself starts, so every boundary in acquisition
# is exercised, deterministically, whatever the host load. After each signal: the runner exits 143, no lock directory
# exists, and no file but the ticket ledger remains.
#
# HVL_SCRIPTS_UNDER_TEST points at another copy of scripts/ (to prove this fails on the unfixed library); ONLY=<name>
# runs one scenario.

set -eu
unset CI HOST_VERIFICATION_LEASE_DISABLE HVL_CAPACITY_LANE HVL_DEBUG_TRACE || true

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPTS="${HVL_SCRIPTS_UNDER_TEST:-$ROOT/scripts}"

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# --- the shims ------------------------------------------------------------------------------------------------------
shim_dir="$tmpdir/shims"
mkdir -p "$shim_dir"
for tool in ln mv rm mkdir rmdir; do
  real="$(command -v "$tool")"
  cat > "$shim_dir/$tool" <<EOF
#!/bin/sh
"$real" "\$@"
status=\$?
# Count only while a step is armed; pause after the armed call until the test says go.
if [ -n "\${SHIM_STATE:-}" ] && [ -f "\$SHIM_STATE/armed" ]; then
  count=\$(( \$(cat "\$SHIM_STATE/count") + 1 ))
  printf '%s\\n' "\$count" > "\$SHIM_STATE/count"
  if [ "\$count" -eq "\$(cat "\$SHIM_STATE/armed")" ]; then
    printf '%s %s\\n' "$tool" "\$*" > "\$SHIM_STATE/paused"
    while [ ! -e "\$SHIM_STATE/go" ]; do sleep 0.02; done
  fi
fi
exit \$status
EOF
  chmod +x "$shim_dir/$tool"
done

# snapshot <root>: each path under <root> with its content checksum (directories by name), one per line.
snapshot() {
  (cd "$1" && find . -mindepth 1 | LC_ALL=C sort | while IFS= read -r path; do
    if [ -f "$path" ]; then printf '%s %s\n' "$path" "$(cksum < "$path")"; else printf '%s dir\n' "$path"; fi
  done) || true
}

# leftovers <scope> <setup snapshot>: every path under the host scope directory (the lease root's parent, which also
# holds the capacity lanes) that a finished, cancelled process may not leave, minus what the scenario's setup put there
# and is still unchanged (a seeded dead owner the runner never reached). Each queue directory (root/, budget/,
# budget-foreground/) keeps its ticket ledger, a deliberate history, and its empty requests/ and waiting/ directories;
# nothing else may remain: no lock directory, owner record, stage file or reclaim token.
leftovers() {
  unexpected_paths "$1" | while IFS= read -r path; do
    current="$(cd "$1" && if [ -f "$path" ]; then printf '%s %s' "$path" "$(cksum < "$path")"; else printf '%s dir' "$path"; fi)"
    grep -Fxq -- "$current" "$2" || printf '%s\n' "$path"
  done
}

unexpected_paths() {
  (cd "$1" && find . -mindepth 1 \
    ! \( -type d \( -path './root' -o -path './budget' -o -path './budget-foreground' \) \) \
    ! -path './*/tickets' ! -path './*/tickets/*' \
    ! \( -type d \( -path './*/requests' -o -path './*/waiting' \) \) \
    -print | LC_ALL=C sort) || true
}

# interrupt_every_step <name> <setup command> <runner program>
# Runs <runner program> (a `sh -c` script, with LEASE_ROOT, SCRIPTS and the job's `started` path in its environment)
# once per boundary, signalling it at that boundary, until the job starts before the armed boundary is reached.
interrupt_every_step() {
  [ -z "${ONLY:-}" ] || [ "$ONLY" = "$1" ] || return 0
  name="$1"
  setup="$2"
  program="$3"
  step=1
  while :; do
    [ "$step" -le 400 ] || fail "$name: more than 400 steps before the job started; the shim counting is broken"
    case_dir="$tmpdir/$name-$step"
    state="$case_dir/state"
    scope="$case_dir/scope"
    lease_root="$scope/root"
    mkdir -p "$state" "$lease_root"
    printf '0\n' > "$state/count"
    (LEASE_ROOT="$lease_root" SCRIPTS="$SCRIPTS" sh -c "$setup") || fail "$name: setup failed"
    snapshot "$scope" > "$case_dir/setup.snapshot"
    printf '%s\n' "$step" > "$state/armed"

    (
      exec > "$case_dir/runner.log" 2>&1
      PATH="$shim_dir:$PATH" SHIM_STATE="$state" STARTED="$case_dir/started" \
        HOST_VERIFICATION_LEASE_ROOT="$lease_root" HOST_VERIFICATION_LEASE_REPORT_SECONDS=60 \
        LEASE_ROOT="$lease_root" SCRIPTS="$SCRIPTS" exec sh -c "$program"
    ) &
    runner=$!

    # Wait until the runner pauses at the armed boundary, or the job starts first (every boundary is covered).
    while [ ! -e "$state/paused" ] && [ ! -e "$case_dir/started" ]; do
      kill -0 "$runner" 2>/dev/null || break
      sleep 0.02
    done
    if [ ! -e "$state/paused" ]; then
      kill -TERM "$runner" 2>/dev/null || true
      touch "$state/go"
      wait "$runner" 2>/dev/null || true
      [ -e "$case_dir/started" ] || fail "$name: the runner exited before starting its job ($(cat "$case_dir/runner.log"))"
      [ "$step" -gt 1 ] || fail "$name: no lock step was ever paused; the shims are not on the runner's PATH"
      echo "PASS $name: a signal at each of $((step - 1)) steps left nothing behind"
      return 0
    fi

    kill -TERM "$runner"
    touch "$state/go"
    status=0
    wait "$runner" || status=$?
    where="step $step, after: $(cat "$state/paused")"
    [ "$status" -eq 143 ] || fail "$name: $where: expected exit 143, got $status ($(cat "$case_dir/runner.log"))"
    left="$(leftovers "$scope" "$case_dir/setup.snapshot")"
    [ -z "$left" ] || fail "$name: $where: left behind:
$left"
    step=$((step + 1))
  done
}

# --- 1. the mutex, taken free ------------------------------------------------------------------------------------------
interrupt_every_step mutex-free ':' '
  exec sh "$SCRIPTS/run-under-host-lease.sh" holder -- sh -c "touch \"\$STARTED\"; sleep 30"
'

# --- 2. the mutex, reclaimed from a dead owner -----------------------------------------------------------------------
# A record naming a pid that cannot be live makes every acquisition go through hvl_owner_reclaim first.
interrupt_every_step mutex-reclaim '
  mkdir -p "$LEASE_ROOT/active"
  printf "pid=999999\nstart_marker=gone\nhost=%s\ncommand=dead\n" "$(hostname)" > "$LEASE_ROOT/active/owner"
' '
  exec sh "$SCRIPTS/run-under-host-lease.sh" holder -- sh -c "touch \"\$STARTED\"; sleep 30"
'

# --- 3. a capacity slot ------------------------------------------------------------------------------------------------
interrupt_every_step slot ':' '
  . "$SCRIPTS/host-verification-lease.sh"
  hvl_acquire_budget_slot full
  trap hvl_release_budget_slot EXIT
  hvl_run_registering_job sh -c "touch \"\$STARTED\"; sleep 30"
'

# --- 4. a capacity slot, reclaimed from a dead owner -----------------------------------------------------------------
# HOST_VERIFICATION_BACKGROUND_BUDGET=1 leaves one slot, so the dead record must be reclaimed before the job can run.
interrupt_every_step slot-reclaim '
  mkdir -p "$LEASE_ROOT/../budget/slot-0"
  printf "pid=999999\nstart_marker=gone\nhost=%s\ncommand=dead\n" "$(hostname)" > "$LEASE_ROOT/../budget/slot-0/owner"
' '
  export HOST_VERIFICATION_BACKGROUND_BUDGET=1
  . "$SCRIPTS/host-verification-lease.sh"
  hvl_acquire_budget_slot full
  trap hvl_release_budget_slot EXIT
  hvl_run_registering_job sh -c "touch \"\$STARTED\"; sleep 30"
'

echo "all host-verification-lease interrupt-every-step scenarios passed"
