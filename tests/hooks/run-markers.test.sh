#!/usr/bin/env bash
# Run markers (#2117): a verification run's leftover processes are stopped by pid when it ends or is cancelled, and the
# processes of a run whose supervisor was killed outright are reported by `verify:local:status` as orphans, without
# stopping them.
# Both markers are exercised: the descriptor (a shell `sleep`) and the environment (a detached Node child, which does
# not inherit extra descriptors).
set -u

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
leak_pids="$tmp/leak-pids"
: > "$leak_pids"
cleanup() {
  for p in $(cat "$leak_pids" 2>/dev/null); do kill -KILL "$p" 2>/dev/null || true; done
  rm -rf "$tmp"
}
trap cleanup EXIT
export HOST_VERIFICATION_LEASE_ROOT="$tmp/scope/push-verification-lease"
# The leftover grace is a deliberate wait in these scenarios; one second is enough to prove it.
export RUN_MARKER_GRACE_SECONDS=1
# The runs below are already admitted: they test what a run leaves behind, not the queue.
export VERIFICATION_PARENT_TICKET=fixture
runs="$tmp/scope/runs"
fail=0
. "$ROOT/tests/hooks/lib/process-running.sh" || exit 1
alive() { process_running "$1"; }

# --- 0. the liveness check itself: a running process is alive, a killed one its parent never reaps is not --------
sh -c 'sleep 30 & echo $! > "$1"; exec sleep 30' sh "$tmp/unreaped-pid" &
never_reaps=$!
for _ in $(seq 1 50); do
  case "$(ps -o command= -p "$never_reaps" 2>/dev/null)" in sleep*) break ;; esac
  sleep 0.1
done
unreaped="$(cat "$tmp/unreaped-pid")"
alive "$unreaped" || { echo "FAIL 0: the running process $unreaped was reported dead"; fail=1; }
kill -KILL "$unreaped"
for _ in $(seq 1 50); do alive "$unreaped" || break; sleep 0.1; done
alive "$unreaped" && { echo "FAIL 0: the killed process $unreaped was reported running"; fail=1; }
kill -0 "$unreaped" 2>/dev/null || { echo "FAIL 0: $unreaped was reaped, so the case was not exercised"; fail=1; }
kill -KILL "$never_reaps"
wait "$never_reaps" 2>/dev/null

# --- 1. a run that leaves a shell child and a detached Node child: both are stopped and named -------------------
node_bin="$(command -v node || true)"
job="$tmp/leaky-job.sh"
cat > "$job" <<EOF
sleep 30 &
echo \$! >> "$leak_pids"
if [ -n "$node_bin" ]; then
  "$node_bin" -e 'const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" }); console.log(c.pid); c.unref();' >> "$leak_pids"
fi
EOF
(cd "$ROOT" && sh scripts/run-with-capacity-slot.sh leaky -- sh "$job") > "$tmp/run1.log" 2>&1
rc=$?
[ "$rc" = 0 ] || { echo "FAIL 1: the run itself exited $rc"; cat "$tmp/run1.log"; fail=1; }
grep -q 'leaky left processes running after it finished' "$tmp/run1.log" ||
  { echo "FAIL 1: the leftovers were not reported"; cat "$tmp/run1.log"; fail=1; }
for p in $(cat "$leak_pids"); do
  alive "$p" && { echo "FAIL 1: leftover $p is still running"; fail=1; }
  grep -q "^ *$p " "$tmp/run1.log" || { echo "FAIL 1: leftover $p is not named in the report"; fail=1; }
done
[ -z "$(ls "$runs" 2>/dev/null)" ] || { echo "FAIL 1: the finished run's record was kept"; ls "$runs"; fail=1; }
[ -n "$node_bin" ] || echo "note: node not on PATH; the environment-marker half of scenario 1 was skipped"

# --- 2. a clean run: no report, no record --------------------------------------------------------------------------
(cd "$ROOT" && sh scripts/run-with-capacity-slot.sh tidy -- sh -c 'sleep 0.2 & wait') > "$tmp/run2.log" 2>&1
grep -q 'left processes' "$tmp/run2.log" && { echo "FAIL 2: a clean run reported leftovers"; cat "$tmp/run2.log"; fail=1; }
[ -z "$(ls "$runs" 2>/dev/null)" ] || { echo "FAIL 2: a clean run left a record"; fail=1; }

# --- 3. the supervisor is killed outright: its job is an orphan, reported and left running -------------------------
(cd "$ROOT" && exec sh scripts/run-with-capacity-slot.sh doomed -- sleep 30) > "$tmp/run3.log" 2>&1 &
sup=$!
job_pid=""
for _ in $(seq 1 50); do
  job_pid="$(ps -axo pid=,ppid=,command= 2>/dev/null | awk -v p="$sup" '$2 == p && $3 == "sleep" { print $1; exit }')"
  [ -n "$job_pid" ] && break
  sleep 0.1
done
[ -n "$job_pid" ] || { echo "FAIL 3: the job never started"; cat "$tmp/run3.log"; exit 1; }
echo "$job_pid" >> "$leak_pids"
kill -KILL "$sup"
wait "$sup" 2>/dev/null
. "$ROOT/tests/hooks/lib/scripts-copy.sh"
hook_test_scripts_copy "$ROOT" "$tmp/status-repo"
status_out="$(cd "$tmp/status-repo" && sh scripts/verify-local-status.sh 2>&1)"
printf '%s\n' "$status_out" | grep -E "ORPHAN.*pid=$job_pid( |$)" | grep -q 'label=doomed' ||
  { echo "FAIL 3: verify:local:status did not report the orphan $job_pid:"; printf '%s\n' "$status_out"; fail=1; }
json_out="$(cd "$tmp/status-repo" && sh scripts/verify-local-status.sh --json 2>&1)"
printf '%s' "$json_out" | sed -n 's/.*"orphans":\[//p' | grep -q "\"pid\":$job_pid," ||
  { echo "FAIL 3: --json did not report the orphan:"; printf '%s\n' "$json_out"; fail=1; }
alive "$job_pid" || { echo "FAIL 3: reporting the orphan stopped it; status must stay read-only"; fail=1; }
kill -KILL "$job_pid" 2>/dev/null

# --- 4. a nested run hands the enclosing run's markers back to its shell ------------------------------------------
nested="$(cd "$ROOT" && sh -c '
  set -eu
  . scripts/host-verification-lease.sh
  run_marker_begin outer
  outer_id="$CONQUESTORIA_RUN_ID"; outer_dir="$RUN_MARKER_DIR"
  run_marker_begin inner; run_marker_detach
  [ "$CONQUESTORIA_RUN_ID" = "$outer_id" ] && echo env-restored
  sleep 30 & held=$!
  run_marker_holders "$outer_dir" | grep -qx "$held" && echo fd-restored
  kill "$held"; wait "$held" 2>/dev/null || true
  rm -rf "$outer_dir"
' 2>&1)"
printf '%s' "$nested" | grep -q env-restored || { echo "FAIL 4: the outer run id was not restored: $nested"; fail=1; }
printf '%s' "$nested" | grep -q fd-restored || { echo "FAIL 4: the outer descriptor was not restored: $nested"; fail=1; }

# --- 5. a cancelled run signals a process its job reparented (outside the job tree) and discards its record --------
: > "$tmp/stray"
(cd "$ROOT" && exec sh scripts/run-with-capacity-slot.sh cancelled -- \
  sh -c '(sleep 30 & echo $! > "$1") ; sleep 30' _ "$tmp/stray") > "$tmp/run5.log" 2>&1 &
sup=$!
for _ in $(seq 1 50); do [ -s "$tmp/stray" ] && break; sleep 0.1; done
stray="$(cat "$tmp/stray")"
[ -n "$stray" ] || { echo "FAIL 5: the job never started"; cat "$tmp/run5.log"; exit 1; }
echo "$stray" >> "$leak_pids"
kill -TERM "$sup"
wait "$sup"
rc=$?
[ "$rc" = 143 ] || { echo "FAIL 5: the cancelled run exited $rc, not 143"; cat "$tmp/run5.log"; fail=1; }
for _ in $(seq 1 20); do alive "$stray" || break; sleep 0.1; done
alive "$stray" && { echo "FAIL 5: the reparented $stray outlived the cancelled run"; fail=1; }
[ -z "$(ls "$runs" 2>/dev/null)" ] || { echo "FAIL 5: the cancelled run's record was kept"; ls "$runs"; fail=1; }

# --- 6. a run being created is never pruned by another run starting (CI saw the starting run die silently) ---------
# A fake git holds run_marker_begin between creating its run directory and writing its owner record, until a release
# file appears; another run's prune runs in that window. It used to delete the half-made record, and the starting run's
# `exec 7>>marker` then killed its shell before the job ran.
fake_bin="$tmp/slow-git-bin"
mkdir -p "$fake_bin"
real_git="$(command -v git)"
cat > "$fake_bin/git" <<EOF
#!/bin/sh
case "\$*" in
  "rev-parse --abbrev-ref HEAD")
    while [ ! -e "$tmp/release-begin" ] && [ -d "$tmp" ]; do sleep 0.05; done ;;
esac
exec "$real_git" "\$@"
EOF
chmod +x "$fake_bin/git"
(cd "$ROOT" && PATH="$fake_bin:$PATH" exec sh scripts/run-with-capacity-slot.sh starting -- sh -c 'echo job-ran') \
  > "$tmp/run6.log" 2>&1 &
sup=$!
for _ in $(seq 1 100); do [ -n "$(ls -A "$runs" 2>/dev/null)" ] && break; sleep 0.05; done
[ -n "$(ls -A "$runs" 2>/dev/null)" ] || { echo "FAIL 6: the starting run never created its record"; cat "$tmp/run6.log"; fail=1; }
[ -z "$(ls "$runs" 2>/dev/null)" ] ||
  { echo "FAIL 6: a record was published before its owner was written"; ls -A "$runs"; fail=1; }
sh -c ". '$ROOT/scripts/host-verification-lease.sh'; run_marker_prune '$runs'"
: > "$tmp/release-begin"
wait "$sup"
rc=$?
[ "$rc" = 0 ] || { echo "FAIL 6: the starting run exited $rc after another run pruned"; cat "$tmp/run6.log"; fail=1; }
grep -q job-ran "$tmp/run6.log" || { echo "FAIL 6: the starting run's job never ran"; cat "$tmp/run6.log"; fail=1; }
[ -z "$(ls -A "$runs" 2>/dev/null)" ] || { echo "FAIL 6: the run left a record"; ls -A "$runs"; fail=1; }

# --- 7. a staging record whose creator died is pruned; one whose creator lives is kept ------------------------------
sh -c 'exit 0' &
dead_pid=$!
wait "$dead_pid"
mkdir -p "$runs/.creating.$dead_pid-1-1" "$runs/.creating.$$-1-1"
sh -c ". '$ROOT/scripts/host-verification-lease.sh'; run_marker_prune '$runs'"
[ ! -d "$runs/.creating.$dead_pid-1-1" ] || { echo "FAIL 7: a dead creator's staging record was kept"; fail=1; }
[ -d "$runs/.creating.$$-1-1" ] || { echo "FAIL 7: a live creator's staging record was pruned"; fail=1; }
rm -rf "$runs/.creating.$$-1-1"

# --- 8. a cancel that lands while the run's own shell still holds the marker is handled once -------------------------
# Between run_marker_begin and run_marker_detach the supervising shell holds the marker it hands to its job. Its cancel
# handler signalled every holder, itself included, so the handler started again inside itself until dash gave up at its
# recursion limit: minutes later, exit 2 instead of 143 (seen on CI, about 1 cancel in 500 under load). run_marker_detach
# is replaced by a signal to this shell, so the cancel lands in that window every time; the third entry stops the loop.
cat > "$tmp/self-cancel.sh" <<'EOF'
set -eu
. "$1/scripts/host-verification-lease.sh"
entries=0
on_term() {
  entries=$((entries + 1))
  echo "handler-entered $entries"
  [ "$entries" -lt 3 ] || exit 99
  hvl_cancel_and_release TERM 143
}
trap on_term TERM
run_marker_detach() { kill -TERM "$$"; :; }
if [ "$2" = before-job ]; then
  run_marker_begin self-cancel
  run_marker_detach
else
  hvl_run_registering_job sh -c 'echo $$ > "$1"; exec sleep 30' _ "$3"
fi
echo "not cancelled"
EOF
for shell in sh dash; do
  command -v "$shell" >/dev/null 2>&1 || continue
  for window in before-job job-started; do
    : > "$tmp/self-cancel-job"
    (cd "$ROOT" && exec "$shell" "$tmp/self-cancel.sh" "$ROOT" "$window" "$tmp/self-cancel-job") > "$tmp/run8.log" 2>&1
    rc=$?
    cat "$tmp/self-cancel-job" >> "$leak_pids"
    [ "$rc" = 143 ] || { echo "FAIL 8 ($shell, $window): the cancelled run exited $rc, not 143"; cat "$tmp/run8.log"; fail=1; }
    [ "$(grep -c '^handler-entered' "$tmp/run8.log")" = 1 ] ||
      { echo "FAIL 8 ($shell, $window): the run signalled itself again"; cat "$tmp/run8.log"; fail=1; }
    [ -z "$(ls -A "$runs" 2>/dev/null)" ] || { echo "FAIL 8 ($shell, $window): the run left a record"; ls -A "$runs"; fail=1; }
    for p in $(cat "$tmp/self-cancel-job"); do
      alive "$p" && { echo "FAIL 8 ($shell, $window): job $p outlived the cancelled run"; fail=1; }
    done
  done
done

[ "$fail" = 0 ] && echo "all run-marker scenarios passed"
exit "$fail"
