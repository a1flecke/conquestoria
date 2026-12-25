#!/usr/bin/env bash
# A signal at ANY step of taking a lock leaves nothing of this process behind (#1627 follow-up).
#
# A cancelled owner once left its lock directory behind on a busy host, twice in a row. `hvl_owner_claim` published the
# owner with `ln stage owner` and then ran `rm stage`; a shell runs a pending trap between any two commands, so a TERM in
# between released the owner record but left the stage file inside the lock directory, and the release's `rmdir` failed.
#
# Rather than force one known window, this test finds them all: PATH shims for every external command that writes or
# removes a lock file pause right AFTER their N-th call, the test signals the runner while it is paused, and the shell
# runs its trap exactly at that boundary. N goes from 1 until the job itself starts, so every boundary in acquisition
# is exercised, deterministically, whatever the host load. After each signal: the runner exits 143, no lock directory
# exists and no file remains.
#
# The lock here is claimed and reclaimed exactly as run-durable-test-suite.sh takes the worktree's durable lock. A signal
# inside a command substitution within `$(( ))` is a separate class: tests/hooks/no-substitution-in-arithmetic.test.sh.
#
# HVL_SCRIPTS_UNDER_TEST points at another copy of scripts/ (to prove this fails on the unfixed library); ONLY=<name>
# runs one scenario.

set -eu
unset CI || true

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

# leftovers <scope> <setup snapshot>: every path under the host scope directory that a finished, cancelled process may
# not leave, minus what the scenario's setup put there and is still unchanged (a seeded dead owner the runner never
# reached). The lock's parent (root/) and the run registry (runs/, #2117) stay as empty directories; nothing else may
# remain: no lock directory, owner record, stage file, reclaim token or run record.
leftovers() {
  unexpected_paths "$1" | while IFS= read -r path; do
    current="$(cd "$1" && if [ -f "$path" ]; then printf '%s %s' "$path" "$(cksum < "$path")"; else printf '%s dir' "$path"; fi)"
    grep -Fxq -- "$current" "$2" || printf '%s\n' "$path"
  done
}

unexpected_paths() {
  (cd "$1" && find . -mindepth 1 \
    ! \( -type d \( -path './root' -o -path './runs' \) \) \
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
    (CASE="$case_dir" LEASE_ROOT="$lease_root" SCRIPTS="$SCRIPTS" sh -c "$setup") || fail "$name: setup failed"
    snapshot "$scope" > "$case_dir/setup.snapshot"
    printf '%s\n' "$step" > "$state/armed"

    # The runner records its own pid before its first lock step, and the wrapper records how it ended, so the verdict
    # never depends on the harness shell's job table.
    (
      exec > "$case_dir/runner.log" 2>&1
      PATH="$shim_dir:$PATH" SHIM_STATE="$state" SHIM_TOOLS="ln mv rm mkdir rmdir" STARTED="$case_dir/started" \
        HOST_VERIFICATION_LEASE_ROOT="$lease_root" \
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
    [ "$status" = 143 ] || fail "$name: $where: expected exit 143, got $status (runner pid $(cat "$case_dir/runner.pid"), job started: $([ -e "$case_dir/started" ] && echo yes || echo no), shimmed calls: $(cat "$state/count"); log: $(cat "$case_dir/runner.log"))"
    left="$(leftovers "$scope" "$case_dir/setup.snapshot")"
    [ -z "$left" ] || fail "$name: $where: left behind:
$left"
    step=$((step + 1))
  done
}

# scenario <interrupt_every_step arguments>: runs one scenario in the background. The scenarios share nothing (each case
# has its own lock and shim state), and nearly all of a case's time is process start-up, so running them side by side cuts the test's wall time without dropping a single boundary (#2110).
scenario_jobs=""
scenario() {
  ( interrupt_every_step "$@" ) > "$tmpdir/scenario-$1.out" 2>&1 &
  scenario_jobs="$scenario_jobs $!:$1"
}

# The runner every scenario uses: take the lock the way run-durable-test-suite.sh does, then run a job.
take_lock_and_run='
  . "$SCRIPTS/host-verification-lease.sh"
  owner="$LEASE_ROOT/lock/owner"
  record="$(printf "pid=%s\nstart_marker=%s\nclaim_id=%s" "$$" "$(hvl_start_marker "$$")" "$(hvl_nonce)")"
  release() {
    hvl_discard_pending
    [ "$(hvl_owner_read "$owner")" = "$record" ] || return 0
    rm -f "$owner"
    rmdir "$LEASE_ROOT/lock"
  }
  trap release EXIT
  trap "hvl_cancel_and_release TERM 143" TERM
  until hvl_owner_claim "$owner" "$record"; do
    held="$(hvl_owner_read "$owner")"
    hvl_record_is_live "$held" || hvl_owner_reclaim "$owner" "$held" || true
  done
  hvl_run_registering_job sh -c "touch \"\$STARTED\"; sleep 30"
'

# --- 1. a free lock ----------------------------------------------------------------------------------------------------
scenario claim-free ':' "$take_lock_and_run"

# --- 2. a lock reclaimed from a dead owner -----------------------------------------------------------------------------
# A record naming a pid that cannot be live makes the claim go through hvl_owner_reclaim first.
scenario claim-reclaim '
  mkdir -p "$LEASE_ROOT/lock"
  printf "pid=999999\nstart_marker=gone\n" > "$LEASE_ROOT/lock/owner"
' "$take_lock_and_run"

failed=""
for job in $scenario_jobs; do
  pid="${job%%:*}"
  wait "$pid" || failed="$failed ${job#*:}"
  cat "$tmpdir/scenario-${job#*:}.out"
done
[ -z "$failed" ] || fail "scenarios failed:$failed"
echo "all host-verification-lease interrupt-every-step scenarios passed"
