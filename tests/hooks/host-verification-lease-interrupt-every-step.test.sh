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
# A second class lives in the same harness: on macOS's /bin/sh (bash 3.2) a signal that arrives during a command
# substitution stays pending, the NEXT forked child runs the trap (and exits 143, so its substitution is empty), and the
# shell itself runs it only at its next command boundary. Inside one `$(( $(hvl_now) - $(hvl_mtime_epoch f) ))` there is
# no boundary: the arithmetic sees an empty operand, the syntax error ends the shell with 1, and the cancelled waiter
# never reports 143. The waiting scenarios pause inside every `date` and `stat` to recreate it; the static guard is
# tests/hooks/no-substitution-in-arithmetic.test.sh.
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
for tool in ln mv rm mkdir rmdir date stat; do
  real="$(command -v "$tool")"
  cat > "$shim_dir/$tool" <<EOF
#!/bin/sh
"$real" "\$@"
status=\$?
# Count only while a step is armed; pause after the armed call until the test says go. Builtins only (case, read):
# every runner passes through these shims at each boundary, so a fork here is paid at every step of every case.
case " \${SHIM_TOOLS:-} " in *" $tool "*) counted=1 ;; *) counted= ;; esac
if [ -n "\$counted" ] && [ -n "\${SHIM_STATE:-}" ] && [ -f "\$SHIM_STATE/armed" ]; then
  read count < "\$SHIM_STATE/count"
  count=\$((count + 1))
  printf '%s\\n' "\$count" > "\$SHIM_STATE/count"
  read armed < "\$SHIM_STATE/armed"
  if [ "\$count" -eq "\$armed" ]; then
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
# the run registry (runs/, #2117) stays as an empty directory; nothing else may remain: no lock directory, owner
# record, stage file, reclaim token or run record.
leftovers() {
  unexpected_paths "$1" | while IFS= read -r path; do
    current="$(cd "$1" && if [ -f "$path" ]; then printf '%s %s' "$path" "$(cksum < "$path")"; else printf '%s dir' "$path"; fi)"
    grep -Fxq -- "$current" "$2" || printf '%s\n' "$path"
  done
}

unexpected_paths() {
  (cd "$1" && find . -mindepth 1 \
    ! \( -type d \( -path './root' -o -path './budget' -o -path './budget-foreground' -o -path './runs' \) \) \
    ! -path './*/tickets' ! -path './*/tickets/*' \
    ! \( -type d \( -path './*/requests' -o -path './*/waiting' \) \) \
    -print | LC_ALL=C sort) || true
}

# stop_holder <case dir>: stops the holder a scenario's setup started, if any, and waits for it to go.
stop_holder() {
  [ -f "$1/holder.pid" ] || return 0
  holder="$(cat "$1/holder.pid")"
  kill -TERM "$holder" 2>/dev/null || true
  tries=0
  while kill -0 "$holder" 2>/dev/null && [ "$tries" -lt 250 ]; do sleep 0.02; tries=$((tries + 1)); done
  rm -f "$1/holder.pid"
}

# interrupt_every_step <name> <setup command> <runner program> [<tools> <max steps>]
# <tools> are the shimmed commands whose calls are counted (default: the lock-file writers). A runner that never starts
# its job (one that waits behind a live holder) is given <max steps>: the boundaries of its first wait iterations.
# A poll makes about two counted calls (the clock, then the owner's mtime) and every poll repeats the same boundaries,
# so 8 steps cover acquisition and several polls. The runner polls every 0.05 s (HOST_VERIFICATION_LEASE_POLL_SECONDS):
# at the default one second, reaching step N of a wait sat out about N/2 seconds of sleep (#2110).
# A setup that starts a holder writes its pid to "$CASE/holder.pid"; it is stopped after each case.
# Runs <runner program> (a `sh -c` script, with LEASE_ROOT, SCRIPTS and the job's `started` path in its environment)
# once per boundary, signalling it at that boundary, until the job starts before the armed boundary is reached.
interrupt_every_step() {
  [ -z "${ONLY:-}" ] || [ "$ONLY" = "$1" ] || return 0
  name="$1"
  setup="$2"
  program="$3"
  tools="${4:-ln mv rm mkdir rmdir}"
  max_steps="${5:-}"
  step=1
  while :; do
    if [ -n "$max_steps" ] && [ "$step" -gt "$max_steps" ]; then
      echo "PASS $name: a signal at each of $max_steps steps of the wait left nothing behind"
      return 0
    fi
    [ "$step" -le 400 ] || fail "$name: more than 400 steps before the job started; the shim counting is broken"
    case_dir="$tmpdir/$name-$step"
    state="$case_dir/state"
    scope="$case_dir/scope"
    lease_root="$scope/root"
    mkdir -p "$state" "$lease_root"
    printf '0\n' > "$state/count"
    (CASE="$case_dir" LEASE_ROOT="$lease_root" SCRIPTS="$SCRIPTS" sh -c "$setup") || fail "$name: setup failed"
    snapshot "$scope" > "$case_dir/setup.snapshot"
    printf '%s\n' "$step" > "$state/armed"

    # The runner records its own pid before its first lock step, and the wrapper records how it ended, so the verdict
    # never depends on the harness shell's job table.
    (
      exec > "$case_dir/runner.log" 2>&1
      PATH="$shim_dir:$PATH" SHIM_STATE="$state" SHIM_TOOLS="$tools" STARTED="$case_dir/started" \
        HOST_VERIFICATION_LEASE_ROOT="$lease_root" HOST_VERIFICATION_LEASE_REPORT_SECONDS=60 \
        HOST_VERIFICATION_LEASE_POLL_SECONDS=0.05 \
        LEASE_ROOT="$lease_root" SCRIPTS="$SCRIPTS" \
        sh -c 'printf "%s\n" "$$" > "$1"; exec sh -c "$2"' _ "$case_dir/runner.pid" "$program" || runner_status=$?
      printf '%s\n' "${runner_status:-0}" > "$case_dir/runner.status"
    ) &
    wrapper=$!

    # Wait until the runner pauses at the armed boundary, or the job starts first (every boundary is covered).
    while [ ! -e "$state/paused" ] && [ ! -e "$case_dir/started" ]; do
      kill -0 "$wrapper" 2>/dev/null || break
      sleep 0.02
    done
    if [ ! -e "$state/paused" ]; then
      [ ! -f "$case_dir/runner.pid" ] || kill -TERM "$(cat "$case_dir/runner.pid")" 2>/dev/null || true
      touch "$state/go"
      wait "$wrapper" 2>/dev/null || true
      stop_holder "$case_dir"
      [ -e "$case_dir/started" ] || fail "$name: the runner exited before starting its job ($(cat "$case_dir/runner.log"))"
      [ "$step" -gt 1 ] || fail "$name: no lock step was ever paused; the shims are not on the runner's PATH"
      echo "PASS $name: a signal at each of $((step - 1)) steps left nothing behind"
      return 0
    fi

    kill -TERM "$(cat "$case_dir/runner.pid")"
    touch "$state/go"
    wait "$wrapper" || true
    status="$(cat "$case_dir/runner.status" 2>/dev/null || echo missing)"
    where="step $step, after: $(cat "$state/paused")"
    stop_holder "$case_dir"
    [ "$status" = 143 ] || fail "$name: $where: expected exit 143, got $status (runner pid $(cat "$case_dir/runner.pid"), job started: $([ -e "$case_dir/started" ] && echo yes || echo no), shimmed calls: $(cat "$state/count"); log: $(cat "$case_dir/runner.log"))"
    left="$(leftovers "$scope" "$case_dir/setup.snapshot")"
    [ -z "$left" ] || fail "$name: $where: left behind:
$left"
    step=$((step + 1))
  done
}

# scenario <interrupt_every_step arguments>: runs one scenario in the background. The scenarios share nothing (each case
# has its own lease root, shim state and holder), and nearly all of a case's time is process start-up and polling
# latency, so running them side by side cuts the test's wall time without dropping a single boundary (#2110).
scenario_jobs=""
scenario() {
  ( interrupt_every_step "$@" ) > "$tmpdir/scenario-$1.out" 2>&1 &
  scenario_jobs="$scenario_jobs $!:$1"
}

# --- 1. the mutex, taken free ------------------------------------------------------------------------------------------
scenario mutex-free ':' '
  exec sh "$SCRIPTS/run-under-host-lease.sh" holder -- sh -c "touch \"\$STARTED\"; sleep 30"
'

# --- 2. the mutex, reclaimed from a dead owner -----------------------------------------------------------------------
# A record naming a pid that cannot be live makes every acquisition go through hvl_owner_reclaim first.
scenario mutex-reclaim '
  mkdir -p "$LEASE_ROOT/active"
  printf "pid=999999\nhostname=%s\nstart_marker=gone\ncommand=dead\n" "$(uname -n)" > "$LEASE_ROOT/active/owner"
' '
  exec sh "$SCRIPTS/run-under-host-lease.sh" holder -- sh -c "touch \"\$STARTED\"; sleep 30"
'

# --- 3. a capacity slot ------------------------------------------------------------------------------------------------
scenario slot ':' '
  . "$SCRIPTS/host-verification-lease.sh"
  hvl_acquire_budget_slot full
  trap hvl_release_budget_slot EXIT
  hvl_run_registering_job sh -c "touch \"\$STARTED\"; sleep 30"
'

# --- 4. a capacity slot, reclaimed from a dead owner -----------------------------------------------------------------
# HOST_VERIFICATION_BACKGROUND_BUDGET=1 leaves one slot, so the dead record must be reclaimed before the job can run.
scenario slot-reclaim '
  mkdir -p "$LEASE_ROOT/../budget/slot-0"
  printf "pid=999999\nhostname=%s\nstart_marker=gone\ncommand=dead\n" "$(uname -n)" > "$LEASE_ROOT/../budget/slot-0/owner"
' '
  export HOST_VERIFICATION_BACKGROUND_BUDGET=1
  . "$SCRIPTS/host-verification-lease.sh"
  hvl_acquire_budget_slot full
  trap hvl_release_budget_slot EXIT
  hvl_run_registering_job sh -c "touch \"\$STARTED\"; sleep 30"
'

# --- 5. waiting behind a live holder of the mutex --------------------------------------------------------------------
# Every poll judges the holder (hvl_is_stale), reading the clock and the owner's mtime; a signal can land inside either.
scenario mutex-wait '
  HOST_VERIFICATION_LEASE_ROOT="$LEASE_ROOT" sh "$SCRIPTS/run-under-host-lease.sh" live-holder -- sleep 600 \
    > "$CASE/holder.log" 2>&1 &
  echo $! > "$CASE/holder.pid"
  tries=0
  while [ ! -f "$LEASE_ROOT/active/owner" ]; do
    [ "$tries" -lt 250 ] || { echo "the holder never took the lease" >&2; exit 1; }
    sleep 0.02; tries=$((tries + 1))
  done
' '
  exec sh "$SCRIPTS/run-under-host-lease.sh" waiter -- sh -c "touch \"\$STARTED\"; sleep 30"
' 'date stat' 8

# --- 6. waiting behind a slot record that names no pid ---------------------------------------------------------------
# A record without a numeric pid is judged by its age (too young to reclaim within the grace), so every poll reads the
# clock and the record's mtime.
scenario slot-wait-young-record '
  mkdir -p "$LEASE_ROOT/../budget/slot-0"
  printf "pid=\nhostname=%s\ncommand=being-written\n" "$(uname -n)" > "$LEASE_ROOT/../budget/slot-0/owner"
' '
  export HOST_VERIFICATION_BACKGROUND_BUDGET=1 HOST_VERIFICATION_LEASE_SHORT_GRACE=600
  . "$SCRIPTS/host-verification-lease.sh"
  hvl_acquire_budget_slot full
  trap hvl_release_budget_slot EXIT
  hvl_run_registering_job sh -c "touch \"\$STARTED\"; sleep 30"
' 'date stat' 8

failed=""
for job in $scenario_jobs; do
  pid="${job%%:*}"
  wait "$pid" || failed="$failed ${job#*:}"
  cat "$tmpdir/scenario-${job#*:}.out"
done
[ -z "$failed" ] || fail "scenarios failed:$failed"
echo "all host-verification-lease interrupt-every-step scenarios passed"
