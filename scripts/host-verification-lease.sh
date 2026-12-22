#!/bin/sh
# Host-wide verification lease and resource budget (#892, #1133).
#
# A local development host can run several linked worktrees at once (see
# `.claude/rules/verification-scheduler.md`). *Suite-scale* verification --
# `yarn test:durable` and the local pre-push test+build gate -- spawns a
# full Vitest worker pool per invocation; two of those overlapping on one
# host can starve each other's worker processes and produce spurious
# pool-startup failures (see the incident this issue fixes: "Timeout
# waiting for worker to respond" before any test file had even started).
# This library's `hvl_acquire`/`hvl_release` provide ONE host-wide mutual-
# exclusion slot for that class of command, implemented as an atomically
# created owner file (see "Owner records" below) so no daemon or network
# service is required.
#
# #1133 items H/J found that two independent single-slot mutexes (this one,
# and run-ai-long-horizon.sh's own separate one) are not, on their own, a
# machine resource policy: plain `yarn test`/`test:regular`/
# `test:intensive-simulations` -- run directly by a developer or agent, the
# most common heavy Vitest invocation of all -- had NO gating whatsoever,
# so any number of them could pile up concurrently with no bound.
# `hvl_acquire_budget_slot`/`hvl_release_budget_slot` add a host-wide
# COUNTING semaphore (as opposed to the single-slot mutex above) that
# `scripts/run-test-suite.sh` now uses for all three of its modes, capping
# the TOTAL number of concurrently active heavyweight Vitest invocations
# host-wide regardless of which command/worktree/agent started them. This
# is a deliberate reversal of this repo's own prior "never lock routine
# yarn test" guidance -- see the acceptance-criteria note on
# `hvl_acquire_budget_slot` below for why.
#
# This library intentionally does not touch worktree-local state
# (`.verification/`, Vite/Vitest caches) -- those remain per-worktree.
#
# This file only defines functions; it has no top-level side effects, so it
# is always safe to `. ` (source) it. Callers are:
#   - scripts/run-under-host-lease.sh (a small CLI: acquire, run one
#     command with signal forwarding, release)
#   - scripts/verify-before-push.sh (sources this directly to bracket its
#     test+build phases with one acquisition)
#   - scripts/run-test-suite.sh (sources this directly for the resource
#     budget only, around each of its three modes)
#
# Public functions:
#   hvl_acquire <label>   Block until the lease is owned by this process (or
#                         until CI mode causes an immediate no-op). On
#                         success, sets HVL_LEASE_DIR/HVL_META_FILE/
#                         HVL_SKIPPED and returns 0.
#   hvl_release           Release the lease iff this process still owns it
#                         (verified against recorded pid + start marker).
#                         Safe to call multiple times and safe to call when
#                         nothing was acquired.
#   hvl_run_registering_job <command...>
#                         Run <command...>, registering its pid (in
#                         HVL_JOB_PID and the held lease's metadata) as soon
#                         as it's known, and return its exit status. Call
#                         after hvl_acquire. This is what lets hvl_is_stale
#                         (#1133 item B) see a real heavyweight job is still
#                         alive even if the supervising shell that called
#                         hvl_acquire is gone. Does not itself install any
#                         signal handling -- see hvl_cancel_and_release.
#   hvl_cancel_and_release <signal> <exit-code>
#                         The INT/TERM handler a caller of
#                         hvl_run_registering_job should install once, at
#                         the top level (spanning every call it makes): if a
#                         job is currently registered, forwards <signal> to
#                         it and every live descendant found by walking the
#                         process table (#1133 item E; see
#                         hvl_job_tree_pids), waits for it, releases the
#                         lease, and exits <exit-code> (130/143 by
#                         convention).
#   hvl_acquire_budget_slot [label]
#                         Block until fewer than the capacity of the
#                         requested lane (#1166: foreground 1 / background
#                         2 by default) other processes hold a slot in that
#                         lane of the SAME resolved budget domain (or until CI mode
#                         causes an immediate no-op). [label] (default
#                         "budget") is recorded into the won slot's owner
#                         file, and into a self-registered waiting record
#                         while blocked (#1133 MR6), so `yarn
#                         verify:local:status` can show which command holds
#                         or wants each slot from durable files alone, never
#                         `ps`. Unlike hvl_acquire,
#                         more than one holder can be inside this section at
#                         once, up to the budget -- it is a COUNTING
#                         semaphore, not a mutex. Tracks reentrancy with a
#                         depth counter keyed by the resolved budget
#                         directory (not a single global flag), so a nested
#                         call against the SAME domain (e.g. a caller that
#                         already holds a slot invoking another function
#                         that also acquires one) is a no-op rather than
#                         double-counting the same logical job, while an
#                         unrelated call against a DIFFERENT domain (a
#                         different HOST_VERIFICATION_LEASE_ROOT, e.g. a
#                         descendant process/test with its own override)
#                         always goes through real acquisition instead of
#                         inheriting an ancestor's unrelated held state.
#   hvl_release_budget_slot
#                         Release the budget slot iff this call is the
#                         outermost of a matched acquire/release pair on
#                         that same domain-keyed depth counter, and it is
#                         the one that originally acquired it. Safe to call
#                         multiple times and safe to call when nothing was
#                         acquired.
#
# Environment overrides (all optional; see tests/hooks/host-verification-
# lease.test.sh for the contract each one is pinned by):
#   HOST_VERIFICATION_LEASE_ROOT           Lease root directory. Defaults to
#                                           ${TMPDIR:-/tmp}/conquestoria-
#                                           verification/<uid>/<hash of the
#                                           canonical git-common-dir>/push-
#                                           verification-lease so every
#                                           linked worktree of one clone
#                                           shares it, unrelated clones /
#                                           users never do, and the whole
#                                           thing lives outside `.git` (see
#                                           hvl_resolve_host_scope_dir, #1133).
#   HOST_VERIFICATION_LEASE_REPORT_SECONDS How often (seconds) to print a
#                                           waiting-status line. Default 15.
#   HOST_VERIFICATION_LEASE_SHORT_GRACE    Seconds to wait before reclaiming
#                                           a lease or slot whose owner record
#                                           has no parseable pid/hostname
#                                           (hvl_owner_claim never writes one;
#                                           an older checkout or a hand edit
#                                           could). Default 10.
#   HOST_VERIFICATION_LEASE_LONG_GRACE     Seconds to wait before reclaiming
#                                           a lease whose liveness cannot be
#                                           verified locally (hostname
#                                           mismatch). This lease root is
#                                           chosen to always be local-disk,
#                                           same-host, so this should not
#                                           trigger in practice; it exists
#                                           as a safety net so a corrupt or
#                                           foreign lease cannot block
#                                           development forever. Default
#                                           3600.
#   CI                                     Any non-empty value disables
#                                           coordination entirely (CI runs
#                                           on isolated, dedicated hardware
#                                           and must not know this exists).
#   DURABLE_JOB_PID_FILE                   If set, hvl_run_registering_job
#                                           also writes the real job's pid
#                                           to this path as soon as it's
#                                           known (#1133 items C/D) -- for a
#                                           caller that wants durable,
#                                           worktree-local liveness
#                                           evidence readable by a separate
#                                           process while the job is still
#                                           running. See
#                                           scripts/run-durable-test-suite.sh.
#   DURABLE_FAILURE_KIND_FILE              If set, a cancellation
#                                           (hvl_cancel_and_release /
#                                           hvl_wait_cancel) writes
#                                           `cancelled` to this path.
#   HVL_CAPACITY_LANE                      `foreground` or `background`
#                                           (default). Which capacity lane
#                                           the next hvl_acquire_budget_slot
#                                           call admits into (#1166); see
#                                           "Capacity lanes" below.
#   HOST_VERIFICATION_FOREGROUND_BUDGET    Foreground-lane slots. Default 1.
#   HOST_VERIFICATION_BACKGROUND_BUDGET    Background-lane slots. Default 2.
#   HOST_VERIFICATION_LEASE_BUDGET         Deprecated alias for
#                                           HOST_VERIFICATION_BACKGROUND_
#                                           BUDGET (the pre-#1166 single,
#                                           fungible budget, default 3).
#                                           CI is unaffected (budget
#                                           acquisition is a no-op there,
#                                           same as the mutex above).
#   HVL_DEBUG_TRACE                        Any non-empty value makes
#                                           hvl_acquire_budget_slot print one
#                                           stderr line per ENTER/WON/
#                                           RECLAIM-CORRUPT/RECLAIM-DEAD
#                                           decision (pid, resolved budget
#                                           dir, slot index). Off by default,
#                                           zero cost when unset. This is
#                                           what surfaced the actual
#                                           mechanism behind #1133 MR5's
#                                           cross-process-tree domain-scoping
#                                           bug (see hvl_acquire_budget_slot's
#                                           own comment) -- a real failure
#                                           that reproduced only inside a
#                                           full `yarn test` invocation and
#                                           never in 15+ standalone runs,
#                                           where the ENTER line's complete
#                                           absence proved the acquire calls
#                                           were never reaching real mkdir
#                                           contention at all.

hvl_now() {
  date +%s
}

# The pause between two polls of a wait, in seconds: HOST_VERIFICATION_LEASE_POLL_SECONDS when it is a positive number
# (digits with at most one decimal point), else 1, so a typo never turns a wait into a busy loop (#2110). Tests that
# drive a waiter through many polls set it low instead of waiting out real seconds. TOTAL: prints, returns 0.
hvl_poll_seconds() {
  hvl_ps_value="${HOST_VERIFICATION_LEASE_POLL_SECONDS:-}"
  case "$hvl_ps_value" in
    '' | *[!0-9.]* | *.*.* | . ) hvl_ps_value=1 ;;
  esac
  case "$hvl_ps_value" in
    *[1-9]*) ;;
    *) hvl_ps_value=1 ;;
  esac
  printf '%s\n' "$hvl_ps_value"
}

hvl_hostname() {
  uname -n
}

# Portable "process start identity" -- pairs with a PID to defend against
# PID reuse (see hvl_is_stale). `ps -o lstart=` is supported by both GNU and
# BSD/macOS ps, unlike /proc/<pid>/stat which does not exist on macOS.
hvl_start_marker() {
  # TOTAL (#1403): empty output, never a failing status, when the pid is gone. This is read in `$(...)`
  # assignments from scripts that run under `set -euo pipefail` (run-ai-long-horizon.sh): `ps` exiting 1 for a
  # pid that just exited would otherwise abort the whole caller with exit 1. "Unreadable" is already handled by
  # every caller as an empty string (treated as inconclusive, never as proof of death).
  { ps -o lstart= -p "$1" 2>/dev/null | sed -e 's/^[ \t]*//' -e 's/[ \t]*$//'; } || true
}

hvl_pid_is_live() {
  kill -0 "$1" 2>/dev/null && return 0
  # #1133 cross-context status-visibility report: `kill -0` failing is not
  # proof of death -- POSIX kill(2) returns EPERM (not ESRCH) when a target
  # process genuinely exists but the caller lacks permission to signal it, a
  # real condition across a sandbox/privilege boundary that still allows a
  # read-only process listing. Confirmed reproduced: from a restricted Codex
  # command context, `yarn verify:local:status` reported a lease as fully
  # idle (0/3 budget slots, no holders) at the exact moment the same command
  # run from the privileged execution context showed two genuinely live
  # holders on disk. `kill -0 2>/dev/null` alone cannot distinguish "gone"
  # from "denied", so fall back to a listing-based check (`ps -p`, which
  # only requires read access, not signal-send permission) before concluding
  # "not live" -- the same "do not trade safety for faster recovery"
  # philosophy `hvl_is_stale`'s unreadable-start-marker branch already
  # applies to process METADATA reads, now applied to the liveness signal
  # itself. This does not fully close the gap for a true PID-namespace
  # container where even `ps` cannot see foreign-namespace PIDs at all (no
  # local probe can prove liveness there) -- that residual is a documented,
  # not-yet-measured limitation, not something this fix claims to solve.
  ps -p "$1" >/dev/null 2>&1
}

# hvl_job_tree_pids <root-pid>
#
# Prints <root-pid> plus every live transitive descendant, space-separated,
# found by walking `ps -eo pid=,ppid=` (portable across BSD/GNU ps). Pairs
# with hvl_run_registering_job (#1133 items B/E). An earlier version of this
# library put the wrapped command in its own OS process group (`set -m`) and
# used a single `kill -SIGNAL -$pgid` to reach it as a unit; that was found
# to be unsafe on at least one real CI runner -- it took down the whole job,
# almost certainly because `set -m`'s new-process-group semantics resolved
# more broadly than intended in that environment. This walk only ever
# touches PIDs reached by explicit parent/child descent from a PID this
# library itself recorded, so it cannot resolve to anything outside that
# explicit set regardless of how the host/CI environment handles process
# groups or sessions.
hvl_job_tree_pids() {
  # TOTAL (#1403): a transient `ps` failure under load must read as "no descendants", not abort a cancel path.
  hvl_snapshot="$(ps -eo pid=,ppid= 2>/dev/null || true)"
  hvl_tree_result="$1"
  hvl_tree_frontier="$1"
  while [ -n "$hvl_tree_frontier" ]; do
    hvl_tree_next=""
    for hvl_tree_p in $hvl_tree_frontier; do
      hvl_tree_kids="$(printf '%s\n' "$hvl_snapshot" | awk -v p="$hvl_tree_p" '$2==p{print $1}')"
      for hvl_tree_k in $hvl_tree_kids; do
        case " $hvl_tree_result " in
          *" $hvl_tree_k "*) ;;
          *)
            hvl_tree_result="$hvl_tree_result $hvl_tree_k"
            hvl_tree_next="$hvl_tree_next $hvl_tree_k"
            ;;
        esac
      done
    done
    hvl_tree_frontier="$hvl_tree_next"
  done
  printf '%s\n' "$hvl_tree_result"
}

hvl_job_pid_is_live() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
  esac
  hvl_pid_is_live "$1"
}

# Portable mtime-as-epoch-seconds: try GNU stat syntax, fall back to BSD.
hvl_mtime_epoch() {
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0
}

# hvl_file_age <file>: whole seconds since <file> was last modified, never negative. TOTAL (#1403); a missing file
# keeps hvl_mtime_epoch's "epoch 0" (very old) answer. An EMPTY clock read means a signal interrupted the substitution
# (bash 3.2, macOS's /bin/sh, can run a pending trap in the next forked child, whose output is then empty): that reads
# as 0, "too young to judge", never as old enough to reclaim, and the shell runs its own trap at the next command.
# Never write `$(( $(hvl_now) - ... ))`: inside one expansion there is no command boundary, so the empty operand is a
# fatal syntax error that replaces the trap's exit status (tests/hooks/no-substitution-in-arithmetic.test.sh).
hvl_file_age() {
  hvl_fa_now="$(hvl_now)"
  hvl_fa_mtime="$(hvl_mtime_epoch "$1")"
  case "$hvl_fa_now" in ''|*[!0-9]*) echo 0; return 0 ;; esac
  case "$hvl_fa_mtime" in ''|*[!0-9]*) echo 0; return 0 ;; esac
  hvl_fa_age=$((hvl_fa_now - hvl_fa_mtime))
  [ "$hvl_fa_age" -ge 0 ] || hvl_fa_age=0
  echo "$hvl_fa_age"
}

hvl_field() {
  # TOTAL (#1403): a missing/just-released metadata file reads as "no value", never a failing status (see
  # hvl_start_marker). Callers already treat empty as "absent".
  { sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1; } || true
}

# --- Owner records: claim and reclaim without ABA (#1612) --------------------
#
# Every lock in this family -- the push-verification mutex (`active/owner`), each capacity slot (`slot-N/owner`) and
# the worktree durable lock (run-durable-test-suite.sh, `<scope>-suite.lock/pid`) -- is a directory whose owner file
# names the holder. Two rules keep "at most one holder" true under every interleaving, not just the likely ones:
#
# 1. The owner file IS the ownership, and it appears complete and exclusively (hvl_owner_claim): the record is
#    written to a private staging file in the same directory and then hard-linked to the owner name. link(2) fails
#    when the name exists, so one claimer wins, and no reader can see a half-written record. The old claim was a
#    `mkdir` followed by a separate write, which left an owner-less window that waiters had to guess about.
# 2. A record judged abandoned is removed only by hvl_owner_reclaim, never by name. The old code read the record,
#    judged its owner dead, and then ran `rm owner; rmdir dir` -- deleting whatever was there by then. When the
#    judged owner released and a new holder claimed the same name in between, the waiter deleted the live holder's
#    record and won the slot itself: two holders of one slot, the 4-for-3 hooks failure in #1612. hvl_owner_reclaim
#    deletes only the exact record it was given. The right to delete a record is a token whose NAME is derived from
#    that record (created with link(2), so exactly one waiter gets it per record), and the record is re-read after
#    the token is held. While the token is held the record cannot change: its owner is dead (no release), claimers
#    fail while it exists, and any other waiter is still judging some other record. A waiter whose judgement is
#    out of date re-reads a different record and backs off.
#
# Liveness itself (hvl_record_is_live) is unchanged: a record is abandoned only on positive evidence that its pid is
# gone or now belongs to a different process.

# A value unique to this claim, so two records never compare equal even for the same pid in the same second.
hvl_nonce() {
  hvl_nonce_rand="$({ od -An -N4 -tu4 /dev/urandom 2>/dev/null | tr -d ' \n'; } || true)"
  printf '%s-%s-%s\n' "$$" "$(hvl_now)" "${hvl_nonce_rand:-0}"
}

# The whole owner record, read once. Empty when it does not exist (TOTAL, see hvl_start_marker).
hvl_owner_read() {
  cat "$1" 2>/dev/null || true
}

# hvl_record_field <record> <key> -- like hvl_field, but over a record already read (one consistent snapshot).
hvl_record_field() {
  { printf '%s\n' "$1" | sed -n "s/^$2=//p" | head -n 1; } || true
}

# Every field a writer in this family puts in a record: hvl_metadata_record, the slot and overflow claims, the wait
# requests, hvl_register_job_pid, the reclaim token and run-durable-test-suite.sh's lock. Kept equal to the fields of
# those writers' printf formats, and every field a judge reads is one of them (tests/hooks/lease-record-schema.test.sh).
HVL_RECORD_FIELDS='pid hostname start_marker command agent branch worktree lane priority origin ticket wait_started_at acquired_at acquired_at_iso cpu_count vitest_max_workers claim_id job_pid'

# hvl_audit_record <judge> <record>
#
# A judge that cannot identify a record's owner falls back to a timer: a record without a numeric pid, or a mutex
# record without a hostname, waits out HOST_VERIFICATION_LEASE_SHORT_GRACE before it is reclaimed. A record this
# library wrote never takes that path by accident. A hand-written test fixture with a misspelt field does, and its test
# still passes, only seconds later at every judgement: `host=` for `hostname=` made one hook test sleep for two minutes
# and pushed the hooks CI job past its limit. With HVL_RECORD_AUDIT_FILE set (tests/hooks/lib/hermetic-env.sh sets it
# for every hook test, and tests/hooks/run.sh fails a test that leaves a line in it), each judged record is checked:
# a field no writer produces, or a mutex record with a numeric pid but no hostname, appends a line naming the judge,
# the problem and the record. Otherwise a no-op. It reports only on positive evidence (an interrupted check reports
# nothing), never changes a decision and never fails its caller.
hvl_audit_record() {
  [ -n "${HVL_RECORD_AUDIT_FILE:-}" ] || return 0
  hvl_aud_report="$({ printf '%s\n' "$2" | awk -v judge="$1" -v fields=" $HVL_RECORD_FIELDS " '
    /^[A-Za-z0-9_]*=/ {
      key = substr($0, 1, index($0, "=") - 1)
      value = substr($0, index($0, "=") + 1)
      if (index(fields, " " key " ") == 0) unknown = unknown " " key
      if (key == "pid" && !seen_pid) { pid = value; seen_pid = 1 }
      if (key == "hostname" && !seen_host) { host = value; seen_host = 1 }
    }
    END {
      if (unknown != "") printf "%s: field(s) no writer produces:%s\n", judge, unknown
      if (judge == "mutex" && pid ~ /^[0-9]+$/ && host == "")
        printf "%s: pid %s without a hostname is judged by the short grace, not by its pid\n", judge, pid
    }'; } || true)"
  [ -n "$hvl_aud_report" ] || return 0
  { printf '%s\n  record: %s\n' "$hvl_aud_report" "$(printf '%s' "$2" | tr '\n' ' ')" >> "$HVL_RECORD_AUDIT_FILE"; } \
    2>/dev/null || true
  return 0
}

# hvl_record_is_live <record>: 0 when the recorded process is still the one that wrote the record, or when that
# cannot be disproved. A missing or unreadable start marker is not proof of PID reuse (ps can fail under load or be
# denied by a sandbox; see hvl_is_stale), so only a live pid with a DIFFERENT readable marker counts as reused.
hvl_record_is_live() {
  hvl_audit_record record "$1"
  hvl_rl_pid="$(hvl_record_field "$1" pid)"
  case "$hvl_rl_pid" in ''|*[!0-9]*) return 1 ;; esac
  hvl_pid_is_live "$hvl_rl_pid" || return 1
  hvl_rl_marker="$(hvl_record_field "$1" start_marker)"
  [ -n "$hvl_rl_marker" ] || return 0
  hvl_rl_current="$(hvl_start_marker "$hvl_rl_pid")"
  [ -z "$hvl_rl_current" ] || [ "$hvl_rl_current" = "$hvl_rl_marker" ]
}

# A lock directory holds its owner record and nothing else (#1627 follow-up). Every file this library stages on the way to
# writing one -- a claim's record, a rewritten owner record, a reclaim token -- lives in the lock directory's PARENT and
# is named in HVL_PENDING_FILE / HVL_PENDING_TOKEN from just before it is created until just after it is gone. A shell
# runs a pending trap between any two commands, so a signal can land between `ln stage owner` and `rm stage`; before
# this, the stage file was inside the lock directory, the handler's `rmdir` failed on it, and the directory was left
# behind (the "lease was left behind after the owner was cancelled" failure). Every cancel and release path calls
# hvl_discard_pending, so whichever step a signal interrupts, this process leaves no file of its own behind.
# HVL_PENDING_DIR is a lock directory a claim is creating: removed only if still empty, so it never disturbs another
# process's claim (a claimer that loses its directory this way retries, see hvl_owner_claim).
HVL_PENDING_FILE=''
HVL_PENDING_TOKEN=''
HVL_PENDING_DIR=''
hvl_discard_pending() {
  [ -z "${HVL_PENDING_FILE:-}" ] || rm -f "$HVL_PENDING_FILE"
  [ -z "${HVL_PENDING_TOKEN:-}" ] || rm -f "$HVL_PENDING_TOKEN"
  [ -z "${HVL_PENDING_DIR:-}" ] || rmdir "$HVL_PENDING_DIR" 2>/dev/null || true
  HVL_PENDING_FILE=''
  HVL_PENDING_TOKEN=''
  HVL_PENDING_DIR=''
}

# hvl_owner_claim <owner-file> <record>
#
# Creates <owner-file> holding <record> iff no owner file exists. Returns 0 when this call created it, 1 when an
# owner already exists, 2 when the directory cannot be created or hard links do not work there. The record is staged in
# the lock directory's parent (a hard link needs the same filesystem, and the parent is on it), never inside it.
hvl_owner_claim() {
  hvl_oc_dir="$(dirname "$1")"
  hvl_oc_stage="$(dirname "$hvl_oc_dir")/.claim.$(basename "$hvl_oc_dir").$(hvl_nonce)"
  hvl_oc_attempt=0
  while [ "$hvl_oc_attempt" -lt 50 ]; do
    hvl_oc_attempt=$((hvl_oc_attempt + 1))
    if [ -e "$1" ]; then
      HVL_PENDING_DIR=''
      return 1
    fi
    HVL_PENDING_DIR="$hvl_oc_dir"
    mkdir -p "$hvl_oc_dir" 2>/dev/null || [ -d "$hvl_oc_dir" ] || break
    HVL_PENDING_FILE="$hvl_oc_stage"
    if printf '%s\n' "$2" > "$hvl_oc_stage" 2>/dev/null; then
      if ln "$hvl_oc_stage" "$1" 2>/dev/null; then
        rm -f "$hvl_oc_stage"
        HVL_PENDING_FILE=''
        HVL_PENDING_DIR=''
        return 0
      fi
      rm -f "$hvl_oc_stage"
    fi
    HVL_PENDING_FILE=''
    # Either the owner file now exists (checked at the top), or a releaser removed the directory between our mkdir
    # and our link; both are ordinary races, so look again.
  done
  hvl_discard_pending
  echo "ERROR: cannot create a lock record at $1 (is the directory writable, and does it support hard links?)" >&2
  return 2
}

# hvl_owner_reclaim <owner-file> <record>
#
# Removes <owner-file> iff it still holds exactly <record>, which the caller has already judged abandoned. Returns 0
# when it removed that record, 1 otherwise (the record changed, or another waiter is already reclaiming it).
# hvl_reclaim_token <owner-file> <record>: the path of the token that grants the exclusive right to reclaim <record>.
# It lives beside the lock directory, never in it (see hvl_discard_pending).
hvl_reclaim_token() {
  hvl_rt_dir="$(dirname "$1")"
  printf '%s/.reclaim.%s.%s\n' "$(dirname "$hvl_rt_dir")" "$(basename "$hvl_rt_dir")" "$(hvl_path_hash "$2")"
}

hvl_owner_reclaim() {
  [ -n "$2" ] || return 1
  hvl_or_dir="$(dirname "$1")"
  hvl_or_parent="$(dirname "$hvl_or_dir")"
  hvl_or_base="$(hvl_reclaim_token "$1" "$2")"
  hvl_or_token="$hvl_or_base"
  hvl_or_stage="$hvl_or_parent/.reclaimer.$(hvl_nonce)"
  HVL_PENDING_FILE="$hvl_or_stage"
  if ! printf 'pid=%s\nstart_marker=%s\n' "$$" "$(hvl_start_marker "$$")" > "$hvl_or_stage" 2>/dev/null; then
    hvl_discard_pending
    return 1
  fi
  while :; do
    HVL_PENDING_TOKEN="$hvl_or_token"
    ln "$hvl_or_stage" "$hvl_or_token" 2>/dev/null && break
    HVL_PENDING_TOKEN=''
    # Another waiter holds the right to reclaim this record. Wait for it unless it died holding the token; then take
    # over through a token named after THAT holder, which is again exclusive.
    hvl_or_holder="$(hvl_owner_read "$hvl_or_token")"
    if [ -z "$hvl_or_holder" ] || hvl_record_is_live "$hvl_or_holder"; then
      hvl_discard_pending
      return 1
    fi
    hvl_or_token="$hvl_or_token.$(hvl_path_hash "$hvl_or_holder")"
  done
  rm -f "$hvl_or_stage"
  HVL_PENDING_FILE=''
  hvl_or_status=1
  if [ "$(hvl_owner_read "$1")" = "$2" ]; then
    rm -f "$1"
    hvl_or_status=0
  fi
  rm -f "$hvl_or_base" "$hvl_or_base".*
  HVL_PENDING_TOKEN=''
  rmdir "$hvl_or_dir" 2>/dev/null || true
  return "$hvl_or_status"
}

hvl_cpu_count() {
  getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo unknown
}

# hvl_detect_branch [dir]
# TOTAL (#1403): prints the current git branch name (or short SHA if detached, or "unknown").
hvl_detect_branch() {
  hvl_db_dir="${1:-$PWD}"
  hvl_db_branch="$(git -C "$hvl_db_dir" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  if [ -z "$hvl_db_branch" ] || [ "$hvl_db_branch" = HEAD ]; then
    hvl_db_branch="$(git -C "$hvl_db_dir" rev-parse --short HEAD 2>/dev/null || true)"
  fi
  hvl_db_branch="$(printf '%s' "${hvl_db_branch:-unknown}" | tr -cd 'A-Za-z0-9._/@+-')"
  printf '%s\n' "${hvl_db_branch:-unknown}"
}

# hvl_agent_env_table
# TOTAL: the harness environment variables that identify each agent runtime,
# one "<agent> <VAR>..." line each, in detection order. The single source for
# hvl_detect_agent and for the hook-test hermetic environment.
hvl_agent_env_table() {
  printf '%s\n' \
    'claude CLAUDECODE CLAUDE_PROJECT_DIR CLAUDE_CODE_ENTRYPOINT' \
    'codex CODEX_SANDBOX CODEX_CI CODEX_THREAD_ID CODEX_HOME' \
    'antigravity ANTIGRAVITY_AGENT ANTIGRAVITY_SESSION GEMINI_CLI AGY_ACCOUNT'
}

# hvl_detect_agent [worktree] [branch]
# TOTAL (#1403): identifies which agent runtime (claude, codex, antigravity, human)
# owns this process. Precedence:
#   1. explicit CONQUESTORIA_AGENT env var (also preserved across setsid by launch-local-verification.sh)
#   2. agent harness env vars
#   3. ancestor process-table walk (bounded to 12 hops)
#   4. branch prefix or worktree path convention fallback
hvl_detect_agent() {
  hvl_da_wt="${1:-$PWD}"
  hvl_da_br="${2:-}"
  if [ -n "${CONQUESTORIA_AGENT:-}" ]; then
    hvl_da_clean="$(printf '%s' "$CONQUESTORIA_AGENT" | tr -cd 'A-Za-z0-9._-')"
    if [ -n "$hvl_da_clean" ]; then
      printf '%s\n' "$hvl_da_clean"
      return 0
    fi
  fi
  hvl_da_env_agent=''
  while read -r hvl_da_name hvl_da_vars; do
    for hvl_da_var in $hvl_da_vars; do
      eval "hvl_da_value=\${$hvl_da_var:-}"
      [ -z "$hvl_da_value" ] || { hvl_da_env_agent="$hvl_da_name"; break 2; }
    done
  done <<HVL_AGENT_TABLE
$(hvl_agent_env_table)
HVL_AGENT_TABLE
  if [ -n "$hvl_da_env_agent" ]; then
    printf '%s\n' "$hvl_da_env_agent"
    return 0
  fi

  hvl_da_pid="$$"
  hvl_da_hops=0
  while [ "$hvl_da_hops" -lt 12 ]; do
    hvl_da_hops=$((hvl_da_hops + 1))
    hvl_da_line="$({ ps -o ppid=,comm= -p "$hvl_da_pid" 2>/dev/null | head -n 1; } || true)"
    [ -n "$hvl_da_line" ] || break
    hvl_da_ppid="$(printf '%s\n' "$hvl_da_line" | awk '{print $1}')"
    hvl_da_comm="$(printf '%s\n' "$hvl_da_line" | awk '{$1=""; sub(/^[ \t]+/, ""); print}' | tr '[:upper:]' '[:lower:]')"
    case "$hvl_da_comm" in
      *claude*) printf 'claude\n'; return 0 ;;
      *codex*) printf 'codex\n'; return 0 ;;
      *antigravity*|*gemini*) printf 'antigravity\n'; return 0 ;;
    esac
    case "$hvl_da_ppid" in ''|*[!0-9]*) break ;; esac
    [ "$hvl_da_ppid" -gt 1 ] || break
    [ "$hvl_da_ppid" != "$hvl_da_pid" ] || break
    hvl_da_pid="$hvl_da_ppid"
  done

  case "$hvl_da_br" in
    claude/*) printf 'claude\n'; return 0 ;;
    codex/*) printf 'codex\n'; return 0 ;;
    antigravity/*) printf 'antigravity\n'; return 0 ;;
  esac
  case "$hvl_da_wt" in
    */.claude/*|*/claude-*) printf 'claude\n'; return 0 ;;
    */.codex/*|*/codex-*) printf 'codex\n'; return 0 ;;
    */antigravity-*) printf 'antigravity\n'; return 0 ;;
  esac
  printf 'human\n'
}

# hvl_infer_agent_from_worktree <worktree> [branch]
# TOTAL (#1403): read-side fallback for legacy owner/waiting records that predate
# agent= metadata. Inspects ONLY the foreign record's branch/worktree path (never
# the observer's own env vars or parent processes).
hvl_infer_agent_from_worktree() {
  hvl_ia_wt="${1:-}"
  hvl_ia_br="${2:-}"
  case "$hvl_ia_br" in
    claude/*) printf 'claude\n'; return 0 ;;
    codex/*) printf 'codex\n'; return 0 ;;
    antigravity/*) printf 'antigravity\n'; return 0 ;;
  esac
  case "$hvl_ia_wt" in
    */.claude/*|*/claude-*) printf 'claude\n'; return 0 ;;
    */.codex/*|*/codex-*) printf 'codex\n'; return 0 ;;
    */antigravity-*) printf 'antigravity\n'; return 0 ;;
  esac
  printf 'unknown\n'
}

# hvl_next_ticket <domain-dir>
# TOTAL (#1403): allocates a lock-free, strictly monotonic zero-padded 10-digit FIFO ticket
# using atomic mkdir on <domain-dir>/tickets/<seq> with a .last hint file for O(1) allocation
# and best-effort pruning of old sequence directories.
hvl_next_ticket() {
  hvl_nt_dir="$1/tickets"
  mkdir -p "$hvl_nt_dir" 2>/dev/null || true
  hvl_nt_seq=0
  if [ -f "$hvl_nt_dir/.last" ]; then
    hvl_nt_read="$(cat "$hvl_nt_dir/.last" 2>/dev/null || true)"
    case "$hvl_nt_read" in ''|*[!0-9]*) hvl_nt_seq=0 ;; *) hvl_nt_seq="$hvl_nt_read" ;; esac
  fi
  hvl_nt_tries=0
  while [ "$hvl_nt_tries" -lt 1000 ]; do
    hvl_nt_tries=$((hvl_nt_tries + 1))
    hvl_nt_seq=$((hvl_nt_seq + 1))
    hvl_nt_padded="$(printf '%010d' "$hvl_nt_seq")"
    if mkdir "$hvl_nt_dir/$hvl_nt_padded" 2>/dev/null; then
      HVL_PENDING_FILE="$hvl_nt_dir/.last.tmp.$$"
      if printf '%s\n' "$hvl_nt_seq" > "$hvl_nt_dir/.last.tmp.$$" 2>/dev/null; then
        mv -f "$hvl_nt_dir/.last.tmp.$$" "$hvl_nt_dir/.last" 2>/dev/null || rm -f "$hvl_nt_dir/.last.tmp.$$" 2>/dev/null || true
      fi
      HVL_PENDING_FILE=''
      if [ "$hvl_nt_seq" -gt 32 ]; then
        hvl_nt_old=$((hvl_nt_seq - 32))
        rmdir "$hvl_nt_dir/$(printf '%010d' "$hvl_nt_old")" 2>/dev/null || true
      fi
      printf '%s\n' "$hvl_nt_padded"
      return 0
    fi
  done
  printf '%010d\n' "$(hvl_now)"
}

# hvl_command_priority <lane> <label>
# TOTAL (#1403): maps a verification job to its base priority tier (lower = higher priority):
#   0 (P0): foreground publication (pre-push, verify-pr)
#   1 (P1): active dev / PR prep (regular, full, intensive-simulations)
#   2 (P2): long background diagnostics (ai-long)
hvl_command_priority() {
  hvl_cp_lane="${1:-background}"
  hvl_cp_label="${2:-budget}"
  if [ "$hvl_cp_lane" = foreground ]; then
    printf '0\n'
    return 0
  fi
  case "$hvl_cp_label" in
    ai-long|ai-long-*) printf '2\n' ;;
    *) printf '1\n' ;;
  esac
}

# hvl_effective_priority <base-priority> <wait-started-at> <now>
# TOTAL (#1403): applies anti-starvation aging. A P2 waiter waiting longer than
# HVL_PRIORITY_AGING_SECONDS (default 600s) is promoted to P1 so long diagnostics
# never starve indefinitely during continuous dev traffic.
hvl_effective_priority() {
  hvl_ep_base="${1:-1}"
  hvl_ep_at="${2:-0}"
  hvl_ep_now="${3:-0}"
  hvl_ep_aging="${HVL_PRIORITY_AGING_SECONDS:-600}"
  case "$hvl_ep_base" in ''|*[!0-9]*) hvl_ep_base=1 ;; esac
  case "$hvl_ep_at" in ''|*[!0-9]*) hvl_ep_at="$hvl_ep_now" ;; esac
  case "$hvl_ep_aging" in ''|*[!0-9]*) hvl_ep_aging=600 ;; esac
  if [ "$hvl_ep_base" -gt 1 ] && [ "$hvl_ep_aging" -gt 0 ]; then
    hvl_ep_waited=$((hvl_ep_now - hvl_ep_at))
    if [ "$hvl_ep_waited" -ge "$hvl_ep_aging" ]; then
      hvl_ep_base=1
    fi
  fi
  printf '%s\n' "$hvl_ep_base"
}

# The visible waiting link is withdrawn before publishing ownership (#1377).
# Keep a stable request during that handoff so admission still sees the ticket.
hvl_register_waiter() {
  hvl_rw_request="$2"
  mkdir -p "$1" "${hvl_rw_request%/*}" || return 1
  if printf '%s\n' "$3" > "$hvl_rw_request.stage" && mv -f "$hvl_rw_request.stage" "$hvl_rw_request" \
    && rm -f "$1/$$" && ln "$hvl_rw_request" "$1/$$"; then
    return 0
  fi
  rm -f "$hvl_rw_request.stage" "$hvl_rw_request"
  return 1
}

# TOTAL (#1403): include visible-only records from older worktrees and fixtures.
hvl_admission_pids() {
  { for hvl_ap_file in "${1%/waiting}/requests"/* "$1"/*; do
    [ -f "$hvl_ap_file" ] || continue
    hvl_ap_pid="${hvl_ap_file##*/}"
    case "$hvl_ap_pid" in ''|*[!0-9]*) continue ;; esac
    printf '%s\n' "$hvl_ap_pid"
  done | LC_ALL=C sort -u; } || true
}

# TOTAL (#1403): a waiter may finish admission between enumeration and lookup.
hvl_admission_record() {
  hvl_ar_record="$(hvl_owner_read "$1/$2")"
  if [ -n "$hvl_ar_record" ]; then
    printf '%s\n' "$hvl_ar_record"
  else
    hvl_owner_read "${1%/waiting}/requests/$2"
  fi
}

# hvl_fifo_should_yield <waiting-dir> <my-ticket> <free-slots> <free-since> [my-base-prio] [my-wait-started]
# Predicate: returns 0 (yield) when at least <free-slots> higher-priority (or same-priority,
# older-ticket) live waiters exist in <waiting-dir> and the free window has not exceeded
# HVL_FIFO_HEAD_GRACE_SECONDS (default 3s; negative disables takeover). Returns 1 when
# this waiter may attempt to claim.
hvl_fifo_should_yield() {
  hvl_fy_dir="$1"
  hvl_fy_ticket="$2"
  hvl_fy_free="$3"
  hvl_fy_since="$4"
  hvl_fy_my_base="${5:-1}"
  hvl_fy_my_at="${6:-0}"
  hvl_fy_grace="${HVL_FIFO_HEAD_GRACE_SECONDS:-3}"
  [ -n "$hvl_fy_ticket" ] || return 1
  [ -d "$hvl_fy_dir" ] || return 1
  hvl_fy_now="$(hvl_now)"
  if [ "$hvl_fy_since" -gt 0 ] && [ "$hvl_fy_grace" -ge 0 ]; then
    hvl_fy_free_age=$(( hvl_fy_now - hvl_fy_since ))
    if [ "$hvl_fy_free_age" -ge "$hvl_fy_grace" ]; then
      return 1
    fi
  fi
  hvl_fy_my_prio="$(hvl_effective_priority "$hvl_fy_my_base" "$hvl_fy_my_at" "$hvl_fy_now")"
  hvl_fy_my_key="${hvl_fy_my_prio}-${hvl_fy_ticket}"
  hvl_fy_older=0
  for hvl_fy_pid in $(hvl_admission_pids "$hvl_fy_dir"); do
    [ "$hvl_fy_pid" != "$$" ] || continue
    hvl_fy_rec="$(hvl_admission_record "$hvl_fy_dir" "$hvl_fy_pid")"
    [ -n "$hvl_fy_rec" ] || continue
    hvl_record_is_live "$hvl_fy_rec" || continue
    hvl_fy_other_at="$(hvl_record_field "$hvl_fy_rec" wait_started_at)"
    case "$hvl_fy_other_at" in ''|*[!0-9]*) hvl_fy_other_at=0 ;; esac
    hvl_fy_other_ticket="$(hvl_record_field "$hvl_fy_rec" ticket)"
    [ -n "$hvl_fy_other_ticket" ] || hvl_fy_other_ticket="$(printf '%010d' "$hvl_fy_other_at")"
    hvl_fy_other_base="$(hvl_record_field "$hvl_fy_rec" priority)"
    if [ -z "$hvl_fy_other_base" ]; then
      hvl_fy_other_base="$(hvl_command_priority "$(hvl_record_field "$hvl_fy_rec" lane)" "$(hvl_record_field "$hvl_fy_rec" command)")"
    fi
    hvl_fy_other_prio="$(hvl_effective_priority "$hvl_fy_other_base" "$hvl_fy_other_at" "$hvl_fy_now")"
    hvl_fy_other_key="${hvl_fy_other_prio}-${hvl_fy_other_ticket}"
    if [ "$hvl_fy_other_key" != "$hvl_fy_my_key" ] \
      && [ "$(printf '%s\n%s\n' "$hvl_fy_other_key" "$hvl_fy_my_key" | LC_ALL=C sort | head -n 1)" = "$hvl_fy_other_key" ]; then
      hvl_fy_older=$((hvl_fy_older + 1))
      if [ "$hvl_fy_older" -ge "$hvl_fy_free" ]; then
        return 0
      fi
    fi
  done
  return 1
}

# hvl_queue_position <waiting-dir> <my-ticket> [my-base-prio] [my-wait-started]
# TOTAL (#1403): prints "<pos>/<total>" among live waiters in <waiting-dir> ordered by (effective_priority, ticket).
hvl_queue_position() {
  hvl_qp_dir="$1"
  hvl_qp_ticket="$2"
  hvl_qp_my_base="${3:-1}"
  hvl_qp_my_at="${4:-0}"
  hvl_qp_now="$(hvl_now)"
  hvl_qp_my_prio="$(hvl_effective_priority "$hvl_qp_my_base" "$hvl_qp_my_at" "$hvl_qp_now")"
  hvl_qp_my_key="${hvl_qp_my_prio}-${hvl_qp_ticket}"
  hvl_qp_ahead=0
  hvl_qp_total=0
  if [ -d "$hvl_qp_dir" ]; then
    for hvl_qp_f in "$hvl_qp_dir"/*; do
      [ -f "$hvl_qp_f" ] || continue
      hvl_qp_rec="$(hvl_owner_read "$hvl_qp_f")"
      hvl_qp_pid="$(hvl_record_field "$hvl_qp_rec" pid)"
      case "$hvl_qp_pid" in ''|*[!0-9]*) continue ;; esac
      hvl_pid_is_live "$hvl_qp_pid" || continue
      hvl_qp_total=$((hvl_qp_total + 1))
      [ "$hvl_qp_pid" != "$$" ] || continue
      hvl_qp_other_at="$(hvl_record_field "$hvl_qp_rec" wait_started_at)"
      case "$hvl_qp_other_at" in ''|*[!0-9]*) hvl_qp_other_at=0 ;; esac
      hvl_qp_other_ticket="$(hvl_record_field "$hvl_qp_rec" ticket)"
      [ -n "$hvl_qp_other_ticket" ] || hvl_qp_other_ticket="$(printf '%010d' "$hvl_qp_other_at")"
      hvl_qp_other_base="$(hvl_record_field "$hvl_qp_rec" priority)"
      if [ -z "$hvl_qp_other_base" ]; then
        hvl_qp_other_base="$(hvl_command_priority "$(hvl_record_field "$hvl_qp_rec" lane)" "$(hvl_record_field "$hvl_qp_rec" command)")"
      fi
      hvl_qp_other_prio="$(hvl_effective_priority "$hvl_qp_other_base" "$hvl_qp_other_at" "$hvl_qp_now")"
      hvl_qp_other_key="${hvl_qp_other_prio}-${hvl_qp_other_ticket}"
      if [ -n "$hvl_qp_ticket" ] && [ "$hvl_qp_other_key" != "$hvl_qp_my_key" ] \
        && [ "$(printf '%s\n%s\n' "$hvl_qp_other_key" "$hvl_qp_my_key" | LC_ALL=C sort | head -n 1)" = "$hvl_qp_other_key" ]; then
        hvl_qp_ahead=$((hvl_qp_ahead + 1))
      fi
    done
  fi
  [ "$hvl_qp_total" -ge 1 ] || hvl_qp_total=1
  printf '%s/%s\n' "$((hvl_qp_ahead + 1))" "$hvl_qp_total"
}

# hvl_format_holders <mutex|budget> <dir>
# TOTAL (#1403): prints a compact comma-separated list of live holders (e.g. "claude@main[full,42s]").
hvl_format_holders() {
  hvl_fh_kind="$1"
  hvl_fh_dir="$2"
  hvl_fh_now="$(hvl_now)"
  hvl_fh_out=""
  if [ "$hvl_fh_kind" = mutex ]; then
    hvl_fh_files="$hvl_fh_dir/active/owner"
  else
    hvl_fh_files=""
    for hvl_fh_s in "$hvl_fh_dir"/slot-*; do
      [ -f "$hvl_fh_s/owner" ] || continue
      hvl_fh_files="$hvl_fh_files $hvl_fh_s/owner"
    done
  fi
  for hvl_fh_f in $hvl_fh_files; do
    [ -f "$hvl_fh_f" ] || continue
    hvl_fh_rec="$(hvl_owner_read "$hvl_fh_f")"
    hvl_fh_pid="$(hvl_record_field "$hvl_fh_rec" pid)"
    case "$hvl_fh_pid" in ''|*[!0-9]*) continue ;; esac
    hvl_pid_is_live "$hvl_fh_pid" || continue
    hvl_fh_agent="$(hvl_record_field "$hvl_fh_rec" agent)"
    hvl_fh_branch="$(hvl_record_field "$hvl_fh_rec" branch)"
    hvl_fh_cmd="$(hvl_record_field "$hvl_fh_rec" command)"
    hvl_fh_at="$(hvl_record_field "$hvl_fh_rec" acquired_at)"
    case "$hvl_fh_at" in ''|*[!0-9]*) hvl_fh_at="$hvl_fh_now" ;; esac
    hvl_fh_el=$((hvl_fh_now - hvl_fh_at))
    [ "$hvl_fh_el" -ge 0 ] || hvl_fh_el=0
    hvl_fh_item="${hvl_fh_agent:-unknown}@${hvl_fh_branch:-?}[${hvl_fh_cmd:-job},${hvl_fh_el}s]"
    if [ -n "$hvl_fh_out" ]; then
      hvl_fh_out="$hvl_fh_out, $hvl_fh_item"
    else
      hvl_fh_out="$hvl_fh_item"
    fi
  done
  printf '%s\n' "$hvl_fh_out"
}

# Portable, stable hash of $1 (used to key a lease directory name). Tries
# common hash tools in order; `cksum` is POSIX-guaranteed so it is always a
# usable last resort even on a minimal system.
hvl_path_hash() {
  if command -v shasum >/dev/null 2>&1; then
    printf '%s' "$1" | shasum -a 256 | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    printf '%s' "$1" | sha256sum | awk '{print $1}'
  elif command -v md5 >/dev/null 2>&1; then
    printf '%s' "$1" | md5
  elif command -v md5sum >/dev/null 2>&1; then
    printf '%s' "$1" | md5sum | awk '{print $1}'
  else
    printf '%s' "$1" | cksum | awk '{print $1"-"$2}'
  fi
}

# hvl_resolve_host_scope_dir
#
# Returns the sandbox-safe, per-user, per-clone base directory every lease
# in this coordination family is rooted under -- both the shared push-
# verification lease this file manages, and any sibling coordination domain
# that wants its own separate lease namespace under the same identity (e.g.
# run-ai-long-horizon.sh's own lease).
#
# #1133: this used to be <git-common-dir>/conquestoria-verification-lease --
# i.e. inside `.git`. Codex's default workspace-write sandbox protects `.git`
# (and, for a linked worktree, the gitdir file's resolved target) read-only,
# so a coordination primitive rooted there is unusable by design for one of
# the two agent runtimes this repo supports; that mismatch was directly
# observed blocking a focused rerun. Moved to a host-shared temp location
# instead, keyed by:
#   - uid, so unrelated users on a shared machine never collide even if
#     $TMPDIR itself is shared (it usually is not on macOS, but is on a
#     typical Linux box defaulting to /tmp); and
#   - a hash of the canonical (absolute) git-common-dir, so every linked
#     worktree of one clone -- which all share that same common dir --
#     resolves to the identical key, while a different clone (even of the
#     same repo, checked out twice) has a different common-dir path and
#     therefore a different key.
# No approval/elevation is required to create or use $TMPDIR, unlike `.git`
# under a restrictive sandbox.
hvl_resolve_host_scope_dir() {
  # #1133: when HOST_VERIFICATION_LEASE_ROOT is overridden (every existing
  # test does this for isolation from the real host lease), derive the
  # scope dir as its parent -- the exact inverse of hvl_resolve_root's own
  # default (`$host_scope_dir/push-verification-lease`) -- so
  # hvl_acquire_budget_slot's `budget` subdirectory lands next to that same
  # overridden root instead of falling through to git-repo resolution
  # (which requires $0 to live in a real checkout's scripts/ directory, not
  # a test fixture's temp script).
  if [ -n "${HOST_VERIFICATION_LEASE_ROOT:-}" ]; then
    dirname "$HOST_VERIFICATION_LEASE_ROOT"
    return 0
  fi

  # Resolved from $0's own directory rather than $PWD so this is correct
  # regardless of the caller's current directory -- every caller (this
  # file itself, or a script that sources it) lives in scripts/, alongside
  # this file, by construction.
  hvl_script_dir="$(cd "$(dirname "$0")" && pwd)"
  hvl_repo_root="$(git -C "$hvl_script_dir" rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -z "$hvl_repo_root" ]; then
    echo 'ERROR: host-verification-lease.sh must run inside a git repository, or set HOST_VERIFICATION_LEASE_ROOT.' >&2
    return 1
  fi

  hvl_common_dir_raw="$(cd "$hvl_repo_root" && git rev-parse --git-common-dir 2>/dev/null || true)"
  if [ -z "$hvl_common_dir_raw" ]; then
    echo 'ERROR: could not resolve the git common directory for the host verification lease root.' >&2
    return 1
  fi
  case "$hvl_common_dir_raw" in
    /*) hvl_common_dir="$hvl_common_dir_raw" ;;
    *) hvl_common_dir="$(cd "$hvl_repo_root" && cd "$hvl_common_dir_raw" && pwd)" ;;
  esac

  hvl_uid="$(id -u 2>/dev/null || echo unknown)"
  hvl_key="$(hvl_path_hash "$hvl_common_dir")"
  hvl_tmp_base="${TMPDIR:-/tmp}"
  hvl_tmp_base="${hvl_tmp_base%/}"
  printf '%s/conquestoria-verification/%s/%s\n' "$hvl_tmp_base" "$hvl_uid" "$hvl_key"
}

hvl_resolve_root() {
  if [ -n "${HOST_VERIFICATION_LEASE_ROOT:-}" ]; then
    printf '%s\n' "$HOST_VERIFICATION_LEASE_ROOT"
    return 0
  fi

  hvl_host_scope_dir="$(hvl_resolve_host_scope_dir)" || return 1
  printf '%s/push-verification-lease\n' "$hvl_host_scope_dir"
}

# --- Capacity lanes (#1166) ---------------------------------------------
#
# Host capacity is split into two independent, NON-borrowable lanes so that
# latency-sensitive publication work (git push, verify:pr) never waits solely
# behind long-running background diagnostics (test:ai-long, another agent's
# test:durable, plain yarn test):
#
#   foreground  HOST_VERIFICATION_FOREGROUND_BUDGET slots (default 1),
#               slot dir <scope>/budget-foreground. Requested only by the
#               publication verifiers (verify-before-push.sh, verify-pr.sh).
#   background  HOST_VERIFICATION_BACKGROUND_BUDGET slots (default 2; the
#               pre-#1166 HOST_VERIFICATION_LEASE_BUDGET is honored as a
#               deprecated alias), slot dir <scope>/budget -- the same path
#               the single pre-#1166 budget used, so an older checkout's
#               holders still count against it.
#
# A caller requests a lane by exporting HVL_CAPACITY_LANE before the process
# that calls hvl_acquire_budget_slot. The request is CONSUMED by that call
# (unset in the acquiring process), so the acquirer's own descendants -- the
# Vitest pool, and the hook-test suite whose fixtures run their own isolated
# lease roots -- default to background instead of inheriting a foreground
# claim they never made. A later acquire in the SAME process reuses the lane
# it already resolved (HVL_BUDGET_LANE, deliberately never exported).
hvl_capacity_lane() {
  hvl_lane_request="${HVL_CAPACITY_LANE:-${HVL_BUDGET_LANE:-background}}"
  case "$hvl_lane_request" in
    foreground|background) printf '%s\n' "$hvl_lane_request" ;;
    *)
      echo "ERROR: HVL_CAPACITY_LANE must be 'foreground' or 'background', got '$hvl_lane_request'." >&2
      return 1
      ;;
  esac
}

# hvl_lane_budget_dir <host-scope-dir> <lane>
hvl_lane_budget_dir() {
  case "$2" in
    foreground) printf '%s/budget-foreground\n' "$1" ;;
    *) printf '%s/budget\n' "$1" ;;
  esac
}

# hvl_lane_capacity <lane>
hvl_lane_capacity() {
  case "$1" in
    foreground) printf '%s\n' "${HOST_VERIFICATION_FOREGROUND_BUDGET:-1}" ;;
    *) printf '%s\n' "${HOST_VERIFICATION_BACKGROUND_BUDGET:-${HOST_VERIFICATION_LEASE_BUDGET:-2}}" ;;
  esac
}

# hvl_lane_capacity_checked <lane>: hvl_lane_capacity for an acquisition. A capacity that is not a positive integer
# fails (returns 1 with a message) instead of admitting nobody: with 0 every waiter queued forever, and with a
# non-number the slot scan's `[ -lt ]` errored, so nothing was ever claimed and the wait never ended either.
hvl_lane_capacity_checked() {
  hvl_lcc_value="$(hvl_lane_capacity "$1")"
  case "$hvl_lcc_value" in
    ''|*[!0-9]*|0|0*)
      echo "ERROR: the $1 host capacity must be a positive integer, got '$hvl_lcc_value' (HOST_VERIFICATION_FOREGROUND_BUDGET / HOST_VERIFICATION_BACKGROUND_BUDGET)." >&2
      return 1
      ;;
  esac
  printf '%s\n' "$hvl_lcc_value"
}

# hvl_env_key <path>: a hash of <path> usable inside an environment variable name (the reentrancy counters
# HVL_LEASE_DEPTH_<key> / HVL_BUDGET_DEPTH_<key>). hvl_path_hash's last-resort cksum form contains '-', which is not.
hvl_env_key() {
  # TOTAL (#1403): read in unguarded `$(...)` assignments.
  { hvl_path_hash "$1" | tr -cd 'A-Za-z0-9_'; } || true
}

# hvl_reclaim_dead_slots <lane-dir> <capacity>
#
# Reclaims every slot of <lane-dir> whose owner record is abandoned (dead pid or reused pid; an unparseable record
# after the short grace), by record and never by name (#1612). The foreground overflow path claims background slots
# without being a background waiter, so before this it only ever took slots with no owner file: a background slot
# left by a killed holder was reclaimed only by a background waiter, and with none queued, overflow stayed disabled.
hvl_reclaim_dead_slots() {
  hvl_rds_idx=0
  while [ "$hvl_rds_idx" -lt "$2" ]; do
    hvl_rds_owner="$1/slot-$hvl_rds_idx/owner"
    hvl_rds_record="$(hvl_owner_read "$hvl_rds_owner")"
    if [ -n "$hvl_rds_record" ]; then
      hvl_rds_abandoned=0
      case "$(hvl_record_field "$hvl_rds_record" pid)" in
        ''|*[!0-9]*)
          hvl_audit_record slot "$hvl_rds_record"
          hvl_rds_age="$(hvl_file_age "$hvl_rds_owner")"
          [ "${hvl_rds_age:-0}" -lt "${HOST_VERIFICATION_LEASE_SHORT_GRACE:-10}" ] || hvl_rds_abandoned=1
          ;;
        *) hvl_record_is_live "$hvl_rds_record" || hvl_rds_abandoned=1 ;;
      esac
      [ "$hvl_rds_abandoned" -eq 0 ] || hvl_owner_reclaim "$hvl_rds_owner" "$hvl_rds_record" || true
    fi
    hvl_rds_idx=$((hvl_rds_idx + 1))
  done
}

hvl_metadata_record() {
  {
    printf 'pid=%s\n' "$$"
    printf 'hostname=%s\n' "$HVL_SELF_HOST"
    printf 'start_marker=%s\n' "$HVL_SELF_MARKER"
    printf 'command=%s\n' "$HVL_LABEL"
    printf 'agent=%s\n' "${HVL_SELF_AGENT:-unknown}"
    printf 'branch=%s\n' "${HVL_SELF_BRANCH:-unknown}"
    printf 'worktree=%s\n' "${HVL_WORKTREE:-$PWD}"
    printf 'acquired_at=%s\n' "$(hvl_now)"
    printf 'acquired_at_iso=%s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || true)"
    printf 'cpu_count=%s\n' "$(hvl_cpu_count)"
    printf 'vitest_max_workers=%s\n' "${VITEST_MAX_WORKERS:-}"
    printf 'claim_id=%s\n' "$(hvl_nonce)"
  } || true
}

# hvl_is_stale <record>
#
# Decide whether the lease record <record> (the owner file read once by the
# caller, so every field comes from the same writer -- #1612) is stale and
# safe to reclaim. Returns 0 (true) if stale, 1 (false) if it must be
# respected (either genuinely live, or too young to judge yet).
hvl_is_stale() {
  hvl_meta="$1"
  hvl_audit_record mutex "$1"
  hvl_age="$(hvl_file_age "$HVL_META_FILE")"
  hvl_age="${hvl_age:-0}"

  hvl_owner_pid="$(hvl_record_field "$hvl_meta" pid)"
  hvl_owner_host="$(hvl_record_field "$hvl_meta" hostname)"
  hvl_owner_marker="$(hvl_record_field "$hvl_meta" start_marker)"
  hvl_owner_job_pid="$(hvl_record_field "$hvl_meta" job_pid)"

  case "$hvl_owner_pid" in
    ''|*[!0-9]*)
      # Corrupt metadata (hvl_owner_claim never writes one; an older
      # checkout or a hand edit could): no parseable pid, so there is no
      # live process to check. Short grace, keyed off the file's mtime.
      [ "$hvl_age" -ge "${HOST_VERIFICATION_LEASE_SHORT_GRACE:-10}" ]
      return
      ;;
  esac
  if [ -z "$hvl_owner_host" ]; then
    [ "$hvl_age" -ge "${HOST_VERIFICATION_LEASE_SHORT_GRACE:-10}" ]
    return
  fi

  if [ "$hvl_owner_host" != "$HVL_SELF_HOST" ]; then
    # This lease root is chosen to be local-disk / same-host only, so this
    # should never legitimately happen. Cannot verify liveness remotely, so
    # use the long safety-net grace rather than assuming it is stale.
    [ "$hvl_age" -ge "${HOST_VERIFICATION_LEASE_LONG_GRACE:-3600}" ]
    return
  fi

  if ! hvl_pid_is_live "$hvl_owner_pid"; then
    # #1133 item B: the supervisor that acquired the lease is gone, but if it
    # registered the real heavyweight job's own pid before dying (see
    # hvl_run_registering_job) and that job is still alive, the lease must
    # not be reclaimed out from under it -- a detached/orphaned job can
    # legitimately keep running (and consuming CPU) after its supervising
    # shell exits, and stealing the lease here would let a second
    # suite-scale verification start while the first is still genuinely
    # active. Only an actually-dead job falls through to reclaim.
    if [ -n "$hvl_owner_job_pid" ] && hvl_job_pid_is_live "$hvl_owner_job_pid"; then
      return 1
    fi
    return 0
  fi

  hvl_current_marker="$(hvl_start_marker "$hvl_owner_pid")"
  if [ -z "$hvl_current_marker" ]; then
    # A live PID with an unreadable start marker is not proof of PID reuse.
    # Access to process metadata can be denied by a sandbox, so stealing the
    # lease here would permit two suite-scale verifications to overlap. Wait
    # for the live PID to exit rather than trading safety for faster recovery.
    return 1
  fi

  if [ -z "$hvl_owner_marker" ]; then
    # #1612: the same rule from the other side. An owner whose own `ps` failed
    # when it acquired recorded an empty marker; comparing that against a
    # readable current marker used to read as "PID reuse" and stole a live
    # lease. An empty recorded marker proves nothing.
    return 1
  fi

  if [ "$hvl_current_marker" != "$hvl_owner_marker" ]; then
    # Same pid, different process (PID reuse): the process that actually
    # holds this pid now started at a different time than the lease
    # metadata records, so the original owner is gone -- unless its
    # registered job is somehow still alive (see above), in which case the
    # same "do not steal a live job" rule applies.
    if [ -n "$hvl_owner_job_pid" ] && hvl_job_pid_is_live "$hvl_owner_job_pid"; then
      return 1
    fi
    return 0
  fi

  return 1
}

hvl_report_waiting() {
  hvl_waited="$1"
  hvl_rw_pos="${2:-}"
  {
    if [ -n "$hvl_rw_pos" ]; then
      echo "Waiting for host verification slot (queue pos=$hvl_rw_pos)..."
    else
      echo 'Waiting for host verification slot...'
    fi
    hvl_owner_pid="$(hvl_field "$HVL_META_FILE" pid)"
    [ -n "$hvl_owner_pid" ] && echo "Held by PID $hvl_owner_pid"
    hvl_owner_agent="$(hvl_field "$HVL_META_FILE" agent)"
    hvl_owner_branch="$(hvl_field "$HVL_META_FILE" branch)"
    [ -n "$hvl_owner_agent" ] && echo "Agent: ${hvl_owner_agent}@${hvl_owner_branch:-?}"
    hvl_owner_cmd="$(hvl_field "$HVL_META_FILE" command)"
    [ -n "$hvl_owner_cmd" ] && echo "Command: $hvl_owner_cmd"
    hvl_owner_wt="$(hvl_field "$HVL_META_FILE" worktree)"
    [ -n "$hvl_owner_wt" ] && echo "Worktree: $hvl_owner_wt"
    echo "Held for: ${hvl_waited}s"
  } >&2
}

# Cancel cleanly while still waiting (i.e. before we own anything): nothing
# to release, just stop -- except a self-registered "waiting" record (#1133
# MR6, see hvl_acquire/hvl_acquire_budget_slot), which would otherwise be
# orphaned since neither function installs an EXIT trap. Shared by both the
# mutex and the budget semaphore's INT/TERM traps; each guard is a no-op
# when that specific function isn't the one currently waiting.
# hvl_record_wait <seconds>
# TOTAL: appends a won acquisition's queue time to $HVL_WAIT_LOG_FILE, so a
# caller that judges a runaway ceiling can exclude time spent waiting.
hvl_record_wait() {
  [ -n "${HVL_WAIT_LOG_FILE:-}" ] || return 0
  [ "${1:-0}" -gt 0 ] 2>/dev/null || return 0
  printf '%s\n' "$1" >> "$HVL_WAIT_LOG_FILE" 2>/dev/null || true
  return 0
}

hvl_wait_cancel() {
  hvl_sig="$1"
  hvl_code="$2"
  [ -z "${hvl_waiting_file:-}" ] || rm -f "$hvl_waiting_file"
  [ -z "${hvl_budget_waiting_file:-}" ] || rm -f "$hvl_budget_waiting_file"
  [ -z "${hvl_request_file:-}" ] || rm -f "$hvl_request_file" "$hvl_request_file.stage"
  [ -z "${hvl_budget_request_file:-}" ] || rm -f "$hvl_budget_request_file" "$hvl_budget_request_file.stage"
  # A signal can land after the claim won but before the wait loop is left: the owner record is already published,
  # so exiting here without releasing would leave a lease (or slot) that only a later reclaim ever clears. Release
  # exactly what this process owns; both are owner-checked, so a wait that never won releases nothing.
  hvl_discard_pending
  hvl_cancel_release_slot
  hvl_release
  echo "Host verification lease wait cancelled ($hvl_sig)." >&2
  [ -n "${DURABLE_FAILURE_KIND_FILE:-}" ] && printf 'cancelled\n' > "$DURABLE_FAILURE_KIND_FILE"
  exit "$hvl_code"
}

# Remove the budget slot this process has already won, if any. Checked against the owner record,
# never by name, for the same reason hvl_release_budget_slot is; the process is about to exit, so the reentrancy depth
# counter is deliberately left alone.
hvl_cancel_release_slot() {
  # hvl_budget_marker is assigned only after the claim returns, so a signal inside the claim itself sees it empty;
  # hvl_budget_slot_dir is set before each attempt. Either way the owner record has to name this process.
  hvl_slot_cancel_dir="${hvl_budget_marker:-${hvl_budget_slot_dir:-}}"
  [ -n "$hvl_slot_cancel_dir" ] || return 0
  hvl_slot_cancel_record="$(hvl_owner_read "$hvl_slot_cancel_dir/owner")"
  [ "$(hvl_record_field "$hvl_slot_cancel_record" pid)" = "$$" ] || return 0
  [ "$(hvl_record_field "$hvl_slot_cancel_record" start_marker)" = "${hvl_budget_self_marker:-}" ] || return 0
  rm -f "$hvl_slot_cancel_dir/owner"
  rmdir "$hvl_slot_cancel_dir" 2>/dev/null || true
}

# hvl_acquire <label>
#
# Blocks until this process owns the host verification lease. In CI, or
# when HOST_VERIFICATION_LEASE_DISABLE is set, this is a no-op: sets
# HVL_SKIPPED=1 and returns immediately, so callers can unconditionally
# pair every hvl_acquire with an hvl_release.
# #2166 INV-1: when running on the real host (HOST_VERIFICATION_LEASE_ROOT unset)
# and the Python SQLite supervisor is present, SQLite is the sole admission authority.
# Bypassing Layer 1's shell slots/mutex eliminates stacked-scheduler hold-and-wait
# while keeping isolated hook tests (which set HOST_VERIFICATION_LEASE_ROOT) intact.
hvl_supervisor_owns_queue() {
  [ -z "${HOST_VERIFICATION_LEASE_ROOT:-}" ] || return 1
  [ -z "${HVL_FORCE_SHELL_LEASE:-}" ] || return 1
  hvl_soq_dir="$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)"
  [ -n "$hvl_soq_dir" ] || return 1
  [ -f "$hvl_soq_dir/verification-supervisor.py" ] || [ -f "$hvl_soq_dir/scripts/verification-supervisor.py" ]
}

hvl_acquire() {
  HVL_LABEL="$1"
  HVL_SKIPPED=0
  HVL_LEASE_NESTED=0
  HVL_WORKTREE="$(pwd)"

  if [ -n "${CI:-}" ] || [ -n "${HOST_VERIFICATION_LEASE_DISABLE:-}" ] || hvl_supervisor_owns_queue; then
    HVL_SKIPPED=1
    return 0
  fi

  hvl_root="$(hvl_resolve_root)" || exit 2
  HVL_LEASE_ROOT_RESOLVED="$hvl_root"
  hvl_lease_domain_key="$(hvl_env_key "$hvl_root")"
  eval "hvl_lease_depth=\$(( \${HVL_LEASE_DEPTH_$hvl_lease_domain_key:-0} + 1 ))"
  eval "export HVL_LEASE_DEPTH_$hvl_lease_domain_key=\"\$hvl_lease_depth\""
  if [ "$hvl_lease_depth" -gt 1 ]; then
    HVL_LEASE_NESTED=1
    HVL_SKIPPED=1
    return 0
  fi
  # Lock order is mutex before capacity (#1166). A process tree that already holds a capacity slot in this scope (the
  # exported depth counter says so, see hvl_acquire_budget_slot) would wait for the mutex while holding the slot; the
  # mutex holder can be waiting for that very slot. Refuse instead of risking that deadlock.
  eval "hvl_lease_slot_depth=\${HVL_BUDGET_DEPTH_$(hvl_env_key "$(dirname "$hvl_root")"):-0}"
  if [ "$hvl_lease_slot_depth" -gt 0 ]; then
    eval "unset HVL_LEASE_DEPTH_$hvl_lease_domain_key"
    HVL_SKIPPED=1
    echo "ERROR: '$HVL_LABEL' asked for the host verification lease while this process tree holds a host capacity slot; take the lease first (lock order: mutex before capacity)." >&2
    exit 2
  fi

  mkdir -p "$hvl_root"
  HVL_LEASE_DIR="$hvl_root/active"
  HVL_META_FILE="$HVL_LEASE_DIR/owner"

  HVL_SELF_HOST="$(hvl_hostname)"
  HVL_SELF_PID="$$"
  HVL_SELF_MARKER="$(hvl_start_marker "$HVL_SELF_PID")"
  HVL_SELF_BRANCH="$(hvl_detect_branch "$HVL_WORKTREE")"
  HVL_SELF_AGENT="$(hvl_detect_agent "$HVL_WORKTREE" "$HVL_SELF_BRANCH")"

  trap 'hvl_wait_cancel INT 130' INT
  trap 'hvl_wait_cancel TERM 143' TERM

  hvl_start_wait="$(hvl_now)"
  hvl_last_report=""
  hvl_report_interval="${HOST_VERIFICATION_LEASE_REPORT_SECONDS:-15}"
  hvl_poll="$(hvl_poll_seconds)"
  hvl_waiting_dir="$hvl_root/waiting"
  hvl_waiting_file="$hvl_waiting_dir/$$"
  hvl_request_file="$hvl_root/requests/$$"
  hvl_my_ticket="$(hvl_next_ticket "$hvl_root")"
  hvl_wait_priority="$(hvl_command_priority background "$HVL_LABEL")"
  hvl_free_since=0
  hvl_register_waiter "$hvl_waiting_dir" "$hvl_request_file" "$(printf 'pid=%s\nstart_marker=%s\ncommand=%s\nagent=%s\nbranch=%s\nworktree=%s\nticket=%s\nwait_started_at=%s' \
    "$$" "$HVL_SELF_MARKER" "$HVL_LABEL" "$HVL_SELF_AGENT" "$HVL_SELF_BRANCH" "$HVL_WORKTREE" "$hvl_my_ticket" "$hvl_start_wait")" || exit 2

  while :; do
    hvl_lease_record="$(hvl_owner_read "$HVL_META_FILE")"
    if [ -z "$hvl_lease_record" ]; then
      if [ "$hvl_free_since" -eq 0 ]; then
        hvl_free_since="$(hvl_now)"
      fi
      if ! hvl_fifo_should_yield "$hvl_waiting_dir" "$hvl_my_ticket" 1 "$hvl_free_since" "$hvl_wait_priority" "$hvl_start_wait"; then
        rm -f "$hvl_waiting_file"
        hvl_claim_status=0
        hvl_owner_claim "$HVL_META_FILE" "$(hvl_metadata_record)" || hvl_claim_status=$?
        [ "$hvl_claim_status" -ne 0 ] || break
        if [ "$hvl_claim_status" -eq 2 ]; then
          rm -f "$hvl_request_file"
          exit 2
        fi
        ln "$hvl_request_file" "$hvl_waiting_file" || exit 2
        hvl_free_since=0
      fi
    else
      hvl_free_since=0
      # Judge and reclaim one snapshot of the record, never the name (#1612).
      if hvl_is_stale "$hvl_lease_record" && hvl_owner_reclaim "$HVL_META_FILE" "$hvl_lease_record"; then
        continue
      fi
    fi

    hvl_now_epoch="$(hvl_now)"
    hvl_waited=$(( hvl_now_epoch - hvl_start_wait ))
    if [ -z "$hvl_last_report" ] || [ $(( hvl_now_epoch - hvl_last_report )) -ge "$hvl_report_interval" ]; then
      hvl_rw_qpos="$(hvl_queue_position "$hvl_waiting_dir" "$hvl_my_ticket" "$hvl_wait_priority" "$hvl_start_wait")"
      hvl_report_waiting "$hvl_waited" "$hvl_rw_qpos"
      hvl_last_report="$hvl_now_epoch"
    fi
    sleep "${hvl_poll:-1}"
  done

  rm -f "$hvl_request_file"
  hvl_request_file=""
  hvl_waiting_file=""
  # Owned from here on. Never fall back to the default disposition: a signal in the gap before the caller installs its
  # own traps would exit 130/143 with the lease still published. The caller's traps replace these.
  trap 'hvl_cancel_and_release INT 130' INT
  trap 'hvl_cancel_and_release TERM 143' TERM
  HVL_ACQUIRED_AT="$(hvl_now)"
  HVL_WAITED_SECONDS=$(( HVL_ACQUIRED_AT - hvl_start_wait ))
  if [ "$HVL_WAITED_SECONDS" -gt 0 ]; then
    echo "host-verification-lease: acquired '$HVL_LABEL' after ${HVL_WAITED_SECONDS}s wait" >&2
  fi
  hvl_record_wait "$HVL_WAITED_SECONDS"
}

# hvl_release
#
# Releases the lease iff this process is still its recorded owner. Safe to
# call after a skipped (CI) acquisition, or when nothing was ever acquired.
hvl_release() {
  hvl_discard_pending
  if [ -n "${HVL_LEASE_ROOT_RESOLVED:-}" ]; then
    hvl_rel_domain_key="$(hvl_env_key "$HVL_LEASE_ROOT_RESOLVED")"
    eval "hvl_rel_depth=\$(( \${HVL_LEASE_DEPTH_$hvl_rel_domain_key:-1} - 1 ))"
    if [ "$hvl_rel_depth" -gt 0 ]; then
      eval "export HVL_LEASE_DEPTH_$hvl_rel_domain_key=\"\$hvl_rel_depth\""
      return 0
    fi
    eval "unset HVL_LEASE_DEPTH_$hvl_rel_domain_key"
  fi
  [ "${HVL_SKIPPED:-1}" -eq 1 ] && return 0
  [ -n "${HVL_LEASE_DIR:-}" ] || return 0
  [ -d "$HVL_LEASE_DIR" ] || return 0
  [ -f "$HVL_META_FILE" ] || return 0

  hvl_release_record="$(hvl_owner_read "$HVL_META_FILE")"
  hvl_owner_pid="$(hvl_record_field "$hvl_release_record" pid)"
  hvl_owner_marker="$(hvl_record_field "$hvl_release_record" start_marker)"
  if [ "$hvl_owner_pid" = "$HVL_SELF_PID" ] && [ "$hvl_owner_marker" = "$HVL_SELF_MARKER" ]; then
    rm -f "$HVL_META_FILE"
    rmdir "$HVL_LEASE_DIR" 2>/dev/null || true
    if [ -n "${HVL_ACQUIRED_AT:-}" ]; then
      hvl_release_now="$(hvl_now)"
      hvl_duration=$(( ${hvl_release_now:-$HVL_ACQUIRED_AT} - HVL_ACQUIRED_AT ))
      echo "host-verification-lease: released '$HVL_LABEL' after ${hvl_duration}s held" >&2
    fi
  fi
}

# hvl_acquire_budget_slot
#
# A host-wide COUNTING semaphore (#1133 items H/J), distinct from the
# single-slot mkdir mutex above: caps the TOTAL number of concurrently
# active heavyweight Vitest invocations, regardless of which command,
# worktree, or agent started them. Before this, only the push-verification
# class and run-ai-long-horizon.sh's own separate lease had any gating at
# all -- plain `yarn test`/`test:regular`/`test:intensive-simulations`
# (scripts/run-test-suite.sh's three modes, and by far the most common
# heavy invocation) had none.
#
# Measured evidence behind the default cap (3): on a 10-core dev machine,
# with the host otherwise quiet, 2/3/4 full `yarn test` invocations started
# simultaneously all completed cleanly -- no worker-pool timeouts, no
# stalls -- at roughly 1.3x/2x/2.5x the solo wall-clock time respectively.
# The default is set with headroom below that measured-safe ceiling (not
# at it) because the real incidents #1133 is about were reportedly NOT
# simultaneous starts; they involved a new process joining an ALREADY-busy
# host, a pattern this measurement session could not fully reproduce under
# controlled timing (4-concurrent did show markedly higher memory pressure
# and load average than 2- or 3-concurrent, consistent with -- but not
# proof of -- that being where risk actually starts). Override with
# HOST_VERIFICATION_LEASE_BUDGET for a host with different characteristics;
# revisit this default if future measurement pins the real threshold more
# precisely.
#
# #1166: that single fungible 3-slot budget is now two non-borrowable lanes
# (see "Capacity lanes" above) -- 1 foreground + 2 background, the same
# 3-job host ceiling, but a background diagnostic can no longer occupy the
# capacity a publication verification needs. The 1+2 split is a starting
# hypothesis from #1166, not a benchmark-proven optimum.
#
# Implemented as HOST_VERIFICATION_LEASE_BUDGET pre-named, NUMBERED slot
# directories (slot-0, slot-1, ...), each claimed with the exact same atomic
# owner-file primitive the single-slot mutex above relies on (hvl_owner_claim;
# before #1612 both used `mkdir` and deleted stale slots by name). An
# earlier version of this function instead counted live marker files and
# compared the count to the budget before writing its own marker -- a
# classic time-of-check-to-time-of-use race (count, then write, as two
# separate steps) that a single isolated test run never hit, but that
# reliably let a 3rd/4th holder in once real host contention (several
# concurrent `yarn test` processes, exactly the scenario this exists to
# guard) widened the gap between those two steps. Creating a specific slot's
# owner file is atomic: at most one process can ever win a given slot, so
# there is no window for two processes to both believe the same slot is
# free. Do not reintroduce a count-then-write scheme here, and do not delete
# a slot by name: an atomic claim is worthless if a waiter can delete the
# winner's record (#1612, see hvl_owner_reclaim).
hvl_acquire_budget_slot() {
  # #1133 MR6: optional label (e.g. "full", "regular"), recorded into the
  # won slot's owner file and any waiting record so `yarn verify:local:status`
  # can show which command holds/wants each slot. Every existing caller that
  # predates this parameter still works unchanged with the "budget" default.
  HVL_BUDGET_LABEL="${1:-budget}"
  HVL_BUDGET_SKIPPED=0
  HVL_BUDGET_NESTED=0

  if [ -n "${CI:-}" ] || [ -n "${HOST_VERIFICATION_LEASE_DISABLE:-}" ] || hvl_supervisor_owns_queue; then
    HVL_BUDGET_SKIPPED=1
    return 0
  fi

  hvl_budget_host_scope_dir="$(hvl_resolve_host_scope_dir)" || exit 2
  hvl_budget_lane="$(hvl_capacity_lane)" || exit 2
  HVL_BUDGET_LANE="$hvl_budget_lane"
  unset HVL_CAPACITY_LANE
  hvl_allow_bg_overflow=0
  if [ "$hvl_budget_lane" = foreground ] && [ "${HVL_ALLOW_BG_OVERFLOW:-0}" = 1 ]; then
    hvl_allow_bg_overflow=1
  fi
  unset HVL_ALLOW_BG_OVERFLOW
  hvl_budget_dir="$(hvl_lane_budget_dir "$hvl_budget_host_scope_dir" "$hvl_budget_lane")"
  hvl_bg_overflow_dir="$(hvl_lane_budget_dir "$hvl_budget_host_scope_dir" background)"
  # Validate both capacities before touching the depth counter, so a bad
  # value fails loudly instead of waiting forever for a slot that cannot exist.
  hvl_budget_max="$(hvl_lane_capacity_checked "$hvl_budget_lane")" || exit 2
  hvl_bg_overflow_max="$(hvl_lane_capacity_checked background)" || exit 2
  case "${HVL_WAIT_DEADLINE_EPOCH:-}" in
    *[!0-9]*)
      echo "ERROR: HVL_WAIT_DEADLINE_EPOCH must be epoch seconds, got '$HVL_WAIT_DEADLINE_EPOCH'." >&2
      exit 2
      ;;
  esac

  # Reentrancy is tracked with a DEPTH counter KEYED BY THE HOST SCOPE (the
  # directory holding both lanes, hashed into the env var name), not by a
  # single global counter and not by lane.
  #
  # Not global: the counter is exported, so descendants inherit it. A hook
  # test under `run-test-suite.sh full` (which holds a real slot) that
  # overrides HOST_VERIFICATION_LEASE_ROOT resolves to a different scope
  # and must go through real acquisition; one global counter made its
  # acquisitions nested no-ops (#1133 MR5,
  # host-verification-lease-budget.test.sh scenario 5).
  #
  # Not per lane: a process tree holds at most ONE slot per scope. Keyed by
  # lane directory, a descendant of a foreground holder (or of a push that
  # overflowed into a background slot) asking for the default background
  # lane did a real acquisition while its ancestor held a slot: one job
  # counted twice, and a hold-and-wait that deadlocks once the background
  # lane is full of such ancestors -- with a 1-slot background lane a push
  # waited forever behind its own slot
  # (host-verification-lease-overflow-nesting.test.sh).
  hvl_budget_domain_key="$(hvl_env_key "$hvl_budget_host_scope_dir")"
  eval "hvl_budget_depth=\$(( \${HVL_BUDGET_DEPTH_$hvl_budget_domain_key:-0} + 1 ))"
  eval "export HVL_BUDGET_DEPTH_$hvl_budget_domain_key=\"\$hvl_budget_depth\""
  if [ "$hvl_budget_depth" -gt 1 ]; then
    HVL_BUDGET_NESTED=1
    return 0
  fi
  if [ -n "${HVL_RUNAWAY_TIMER:-}" ]; then
    eval "unset HVL_BUDGET_DEPTH_$hvl_budget_domain_key"
    echo "ERROR: '$HVL_BUDGET_LABEL' would queue for a $hvl_budget_lane capacity slot inside the '$HVL_RUNAWAY_TIMER' runaway timer, so queue time would count against its ceiling. Acquire the slot before starting the timer." >&2
    exit 2
  fi
  # One process holds at most one slot: a second real acquisition while one
  # is held (another scope) would wait while holding, and would overwrite the
  # held slot's marker so its release frees the wrong one.
  if [ -n "${hvl_budget_held_key:-}" ]; then
    echo "ERROR: this process already holds a host capacity slot; release it before acquiring another (hold-and-wait)." >&2
    exit 2
  fi
  hvl_budget_held_key="$hvl_budget_domain_key"

  [ -z "${HVL_DEBUG_TRACE:-}" ] || echo "$(hvl_now) pid=$$ dir=$hvl_budget_dir ENTER lane=$hvl_budget_lane budget=$hvl_budget_max root_env=[${HOST_VERIFICATION_LEASE_ROOT:-unset}]"  >&2
  mkdir -p "$hvl_budget_dir"
  hvl_budget_self_marker="$(hvl_start_marker "$$")"
  hvl_budget_worktree="$(pwd)"
  hvl_budget_branch="$(hvl_detect_branch "$hvl_budget_worktree")"
  hvl_budget_agent="$(hvl_detect_agent "$hvl_budget_worktree" "$hvl_budget_branch")"
  hvl_budget_priority="$(hvl_command_priority "$hvl_budget_lane" "$HVL_BUDGET_LABEL")"
  hvl_budget_report_interval="${HOST_VERIFICATION_LEASE_REPORT_SECONDS:-15}"
  hvl_budget_poll="$(hvl_poll_seconds)"
  hvl_budget_start_wait="$(hvl_now)"
  hvl_budget_last_report=""
  hvl_budget_marker=""
  hvl_budget_waiting_dir="$hvl_budget_dir/waiting"
  hvl_budget_waiting_file="$hvl_budget_waiting_dir/$$"
  hvl_budget_request_file="$hvl_budget_dir/requests/$$"
  hvl_budget_my_ticket="$(hvl_next_ticket "$hvl_budget_dir")"
  hvl_budget_free_since=0
  hvl_ov_free_since=0

  trap 'hvl_wait_cancel INT 130' INT
  trap 'hvl_wait_cancel TERM 143' TERM
  hvl_register_waiter "$hvl_budget_waiting_dir" "$hvl_budget_request_file" "$(printf 'pid=%s\nstart_marker=%s\ncommand=%s\nlane=%s\npriority=%s\nagent=%s\nbranch=%s\nworktree=%s\nticket=%s\nwait_started_at=%s' \
    "$$" "$hvl_budget_self_marker" "$HVL_BUDGET_LABEL" "$hvl_budget_lane" "$hvl_budget_priority" "$hvl_budget_agent" "$hvl_budget_branch" "$hvl_budget_worktree" "$hvl_budget_my_ticket" "$hvl_budget_start_wait")" || exit 2

  while :; do
    # Only try slots from the free snapshot used for ranking. A release during
    # the scan must not turn an unchecked occupied slot into an eligible claim.
    hvl_budget_free_count=0
    hvl_budget_free_slots=""
    hvl_budget_slot_index=0
    while [ "$hvl_budget_slot_index" -lt "$hvl_budget_max" ]; do
      hvl_budget_owner_file="$hvl_budget_dir/slot-$hvl_budget_slot_index/owner"
      if [ ! -e "$hvl_budget_owner_file" ]; then
        hvl_budget_free_count=$((hvl_budget_free_count + 1))
        hvl_budget_free_slots="$hvl_budget_free_slots $hvl_budget_slot_index"
      else
        hvl_budget_record="$(hvl_owner_read "$hvl_budget_owner_file")"
        hvl_budget_owner_pid="$(hvl_record_field "$hvl_budget_record" pid)"
        hvl_budget_reclaim=""
        case "$hvl_budget_owner_pid" in
          ''|*[!0-9]*)
            hvl_audit_record slot "$hvl_budget_record"
            hvl_budget_slot_age="$(hvl_file_age "$hvl_budget_owner_file")"
            [ "${hvl_budget_slot_age:-0}" -lt "${HOST_VERIFICATION_LEASE_SHORT_GRACE:-10}" ] || hvl_budget_reclaim=RECLAIM-CORRUPT
            ;;
          *)
            # Inconclusive evidence (an unreadable marker, now or when the
            # owner recorded it) counts as alive: ps can transiently fail to
            # fork under exactly the load this budget exists for, and an earlier
            # version reclaimed a live slot that way during a real `yarn test`.
            hvl_record_is_live "$hvl_budget_record" || hvl_budget_reclaim=RECLAIM-DEAD
            ;;
        esac
        if [ -n "$hvl_budget_reclaim" ]; then
          [ -z "${HVL_DEBUG_TRACE:-}" ] || echo "$(hvl_now) pid=$$ dir=$hvl_budget_dir $hvl_budget_reclaim slot=$hvl_budget_slot_index owner_pid=$hvl_budget_owner_pid owner_marker=[$(hvl_record_field "$hvl_budget_record" start_marker)] fresh_marker=[$(hvl_start_marker "${hvl_budget_owner_pid:-0}")]"  >&2
          if hvl_owner_reclaim "$hvl_budget_owner_file" "$hvl_budget_record"; then
            continue
          fi
        fi
      fi
      hvl_budget_slot_index=$((hvl_budget_slot_index + 1))
    done

    if [ "$hvl_budget_free_count" -eq 0 ]; then
      hvl_budget_free_since=0
    else
      [ "$hvl_budget_free_since" -ne 0 ] || hvl_budget_free_since="$(hvl_now)"
      if ! hvl_fifo_should_yield "$hvl_budget_waiting_dir" "$hvl_budget_my_ticket" "$hvl_budget_free_count" \
        "$hvl_budget_free_since" "$hvl_budget_priority" "$hvl_budget_start_wait"; then
        rm -f "$hvl_budget_waiting_file"
        for hvl_budget_slot_index in $hvl_budget_free_slots; do
          hvl_budget_slot_dir="$hvl_budget_dir/slot-$hvl_budget_slot_index"
          hvl_budget_owner_file="$hvl_budget_slot_dir/owner"
          hvl_budget_claim_status=0
          hvl_owner_claim "$hvl_budget_owner_file" "$(printf 'pid=%s\nstart_marker=%s\ncommand=%s\nlane=%s\nagent=%s\nbranch=%s\nworktree=%s\nacquired_at=%s\nacquired_at_iso=%s\nclaim_id=%s' \
              "$$" "$hvl_budget_self_marker" "$HVL_BUDGET_LABEL" "$hvl_budget_lane" "$hvl_budget_agent" "$hvl_budget_branch" "$hvl_budget_worktree" "$(hvl_now)" \
              "$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || true)" "$(hvl_nonce)")" || hvl_budget_claim_status=$?
          if [ "$hvl_budget_claim_status" -eq 0 ]; then
            hvl_budget_marker="$hvl_budget_slot_dir"
            [ -z "${HVL_DEBUG_TRACE:-}" ] || echo "$(hvl_now) pid=$$ dir=$hvl_budget_dir WON slot=$hvl_budget_slot_index marker=[$hvl_budget_self_marker]" >&2
            break
          fi
          if [ "$hvl_budget_claim_status" -eq 2 ]; then
            rm -f "$hvl_budget_request_file"
            exit 2
          fi
        done
        [ -z "$hvl_budget_marker" ] || break
        ln "$hvl_budget_request_file" "$hvl_budget_waiting_file" || exit 2
        hvl_budget_free_since=0
      fi
    fi

    [ -n "$hvl_budget_marker" ] || [ "$hvl_allow_bg_overflow" -ne 1 ] \
      || hvl_reclaim_dead_slots "$hvl_bg_overflow_dir" "$hvl_bg_overflow_max"

    # 1-way foreground -> idle background overflow: when foreground is full (1/1)
    # and HVL_ALLOW_BG_OVERFLOW=1, allow a foreground publication job (P0) to borrow
    # an idle background slot unless a P1 (or aged-to-P1) dev/PR waiter is already
    # queued in background. Fresh P2 (ai-long) waiters yield to P0 pushes so changes
    # keep flowing instead of blocking behind 60-minute diagnostics.
    if [ "$hvl_allow_bg_overflow" -eq 1 ]; then
      hvl_ov_free_slots=""
      hvl_ov_idx=0
      while [ "$hvl_ov_idx" -lt "$hvl_bg_overflow_max" ]; do
        if [ ! -e "$hvl_bg_overflow_dir/slot-$hvl_ov_idx/owner" ]; then
          hvl_ov_free_slots="$hvl_ov_free_slots $hvl_ov_idx"
        fi
        hvl_ov_idx=$((hvl_ov_idx + 1))
      done
      hvl_bg_has_p1_waiter=0
      hvl_ov_now="$(hvl_now)"
      if [ -n "$hvl_ov_free_slots" ]; then
        for hvl_bw_pid in $(hvl_admission_pids "$hvl_bg_overflow_dir/waiting"); do
          hvl_bw_rec="$(hvl_admission_record "$hvl_bg_overflow_dir/waiting" "$hvl_bw_pid")"
          [ -n "$hvl_bw_rec" ] || continue
          hvl_record_is_live "$hvl_bw_rec" || continue
          hvl_bw_at="$(hvl_record_field "$hvl_bw_rec" wait_started_at)"
          hvl_bw_base="$(hvl_record_field "$hvl_bw_rec" priority)"
          if [ -z "$hvl_bw_base" ]; then
            hvl_bw_base="$(hvl_command_priority background "$(hvl_record_field "$hvl_bw_rec" command)")"
          fi
          hvl_bw_eff="$(hvl_effective_priority "$hvl_bw_base" "$hvl_bw_at" "$hvl_ov_now")"
          if [ "$hvl_bw_eff" -le 1 ]; then
            hvl_bg_has_p1_waiter=1
            break
          fi
        done
      fi
      if [ -z "$hvl_ov_free_slots" ] || [ "$hvl_bg_has_p1_waiter" -eq 1 ]; then
        hvl_ov_free_since=0
      else
        [ "$hvl_ov_free_since" -ne 0 ] || hvl_ov_free_since="$hvl_ov_now"
        if ! hvl_fifo_should_yield "$hvl_budget_waiting_dir" "$hvl_budget_my_ticket" 1 \
          "$hvl_ov_free_since" "$hvl_budget_priority" "$hvl_budget_start_wait"; then
          rm -f "$hvl_budget_waiting_file"
          for hvl_ov_idx in $hvl_ov_free_slots; do
            hvl_budget_slot_dir="$hvl_bg_overflow_dir/slot-$hvl_ov_idx"
            hvl_ov_owner_file="$hvl_budget_slot_dir/owner"
            hvl_ov_claim_status=0
            hvl_owner_claim "$hvl_ov_owner_file" "$(printf 'pid=%s\nstart_marker=%s\ncommand=%s\nlane=background\norigin=foreground-overflow\nagent=%s\nbranch=%s\nworktree=%s\nacquired_at=%s\nacquired_at_iso=%s\nclaim_id=%s' \
                "$$" "$hvl_budget_self_marker" "$HVL_BUDGET_LABEL" "$hvl_budget_agent" "$hvl_budget_branch" "$hvl_budget_worktree" "$(hvl_now)" \
                "$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || true)" "$(hvl_nonce)")" || hvl_ov_claim_status=$?
            if [ "$hvl_ov_claim_status" -eq 0 ]; then
              hvl_budget_marker="$hvl_budget_slot_dir"
              [ -z "${HVL_DEBUG_TRACE:-}" ] || echo "$(hvl_now) pid=$$ dir=$hvl_bg_overflow_dir WON-OVERFLOW slot=$hvl_ov_idx marker=[$hvl_budget_self_marker]" >&2
              break
            fi
            if [ "$hvl_ov_claim_status" -eq 2 ]; then
              rm -f "$hvl_budget_request_file"
              exit 2
            fi
          done
          [ -z "$hvl_budget_marker" ] || break
          ln "$hvl_budget_request_file" "$hvl_budget_waiting_file" || exit 2
          hvl_ov_free_since=0
        fi
      fi
    fi

    hvl_budget_now_epoch="$(hvl_now)"
    hvl_budget_waited=$(( hvl_budget_now_epoch - hvl_budget_start_wait ))
    if [ -z "$hvl_budget_last_report" ] || [ $(( hvl_budget_now_epoch - hvl_budget_last_report )) -ge "$hvl_budget_report_interval" ]; then
      hvl_budget_qpos="$(hvl_queue_position "$hvl_budget_dir/waiting" "$hvl_budget_my_ticket" "$hvl_budget_priority" "$hvl_budget_start_wait")"
      hvl_budget_holders="$(hvl_format_holders budget "$hvl_budget_dir")"
      if [ -n "$hvl_budget_holders" ]; then
        echo "host-verification-lease: waiting for a $hvl_budget_lane host capacity slot (pos=$hvl_budget_qpos, $hvl_budget_max/$hvl_budget_max in use by $hvl_budget_holders, ${hvl_budget_waited}s; see yarn verify:local:status)..." >&2
      else
        echo "host-verification-lease: waiting for a $hvl_budget_lane host capacity slot (pos=$hvl_budget_qpos, $hvl_budget_max/$hvl_budget_max in use, ${hvl_budget_waited}s; see yarn verify:local:status)..." >&2
      fi
      hvl_budget_last_report="$hvl_budget_now_epoch"
    fi
    # Bounded wait: a caller that runs under an outer time limit (the push-gate hook) passes its deadline, so the wait
    # ends in a clear failure here instead of in the outer limit, which fails open (see verify-before-push.sh).
    if [ -n "${HVL_WAIT_DEADLINE_EPOCH:-}" ] && [ "$hvl_budget_now_epoch" -ge "$HVL_WAIT_DEADLINE_EPOCH" ]; then
      hvl_budget_abandon_wait
      return 75
    fi
    sleep "${hvl_budget_poll:-1}"
  done

  rm -f "$hvl_budget_request_file"
  hvl_budget_request_file=""
  hvl_budget_waiting_file=""
  trap 'hvl_cancel_and_release INT 130' INT
  trap 'hvl_cancel_and_release TERM 143' TERM
  hvl_budget_acquired_at="$(hvl_now)"
  hvl_budget_waited_seconds=$(( hvl_budget_acquired_at - hvl_budget_start_wait ))
  if [ "$hvl_budget_waited_seconds" -gt 0 ]; then
    echo "host-verification-lease: acquired a $hvl_budget_lane host capacity slot after ${hvl_budget_waited_seconds}s wait" >&2
  fi
  hvl_record_wait "$hvl_budget_waited_seconds"
}

# hvl_budget_abandon_wait: give up a budget wait that never won a slot (HVL_WAIT_DEADLINE_EPOCH passed). Withdraws
# every queue record, undoes this call's reentrancy depth, so a later acquire in the process starts clean, and
# restores the default INT/TERM disposition the wait replaced. Returns from hvl_acquire_budget_slot with 75.
hvl_budget_abandon_wait() {
  [ -z "${hvl_budget_waiting_file:-}" ] || rm -f "$hvl_budget_waiting_file"
  [ -z "${hvl_budget_request_file:-}" ] || rm -f "$hvl_budget_request_file" "$hvl_budget_request_file.stage"
  hvl_budget_waiting_file=""
  eval "unset HVL_BUDGET_DEPTH_$hvl_budget_domain_key"
  hvl_budget_held_key=""
  hvl_budget_domain_key=""
  trap - INT TERM
  hvl_budget_gave_up_at="$(hvl_now)"
  echo "host-verification-lease: gave up waiting for a $hvl_budget_lane host capacity slot at the caller's deadline after $(( ${hvl_budget_gave_up_at:-$hvl_budget_start_wait} - hvl_budget_start_wait ))s." >&2
}

# hvl_release_budget_slot
#
# Releases the budget slot iff this call is the outermost of a matched
# acquire/release pair on this process's depth counter (see the reentrancy
# comment in hvl_acquire_budget_slot) AND it is the one that originally
# acquired it (verified against recorded pid + start marker, same as
# hvl_release does for the mutex -- protects against releasing a slot that
# was reclaimed out from under a false-positive staleness read). A no-op
# after a skipped (CI) acquisition, a still-nested release, or when nothing
# was acquired.
hvl_release_budget_slot() {
  hvl_discard_pending
  [ "${HVL_BUDGET_SKIPPED:-0}" -eq 1 ] && return 0

  # hvl_budget_domain_key is a plain (non-exported) shell variable set by the
  # matching hvl_acquire_budget_slot call earlier in this SAME process --
  # release always runs in the same process/shell as its acquire, by this
  # library's own convention, the same way hvl_budget_marker already
  # carries over without being exported. Reusing it here (rather than
  # re-resolving) guarantees the depth counter decremented here is the
  # exact same scope-keyed one the matching acquire incremented. A release
  # with no acquire in this process touches nothing.
  [ -n "${hvl_budget_domain_key:-}" ] || return 0
  eval "hvl_budget_depth=\$(( \${HVL_BUDGET_DEPTH_$hvl_budget_domain_key:-1} - 1 ))"
  if [ "$hvl_budget_depth" -gt 0 ]; then
    eval "export HVL_BUDGET_DEPTH_$hvl_budget_domain_key=\"\$hvl_budget_depth\""
    return 0
  fi
  eval "unset HVL_BUDGET_DEPTH_$hvl_budget_domain_key"
  hvl_budget_held_key=""
  hvl_budget_domain_key=""

  [ -n "${hvl_budget_marker:-}" ] || return 0
  hvl_budget_release_record="$(hvl_owner_read "$hvl_budget_marker/owner")"
  hvl_budget_release_owner_pid="$(hvl_record_field "$hvl_budget_release_record" pid)"
  hvl_budget_release_owner_marker="$(hvl_record_field "$hvl_budget_release_record" start_marker)"
  if [ "$hvl_budget_release_owner_pid" = "$$" ] && [ "$hvl_budget_release_owner_marker" = "$hvl_budget_self_marker" ]; then
    rm -f "$hvl_budget_marker/owner"
    rmdir "$hvl_budget_marker" 2>/dev/null || true
  fi
  hvl_budget_marker=""
}

# hvl_register_job_pid <pid>
#
# Records the real heavyweight job's own pid into the metadata of the lease
# THIS process currently holds, preserving every other field. A no-op when
# nothing was acquired (CI/skipped) or the lease is somehow no longer held --
# registration is best-effort and must never itself fail a caller.
hvl_register_job_pid() {
  [ "${HVL_SKIPPED:-1}" -eq 1 ] && return 0
  [ -n "${HVL_LEASE_DIR:-}" ] && [ -f "${HVL_META_FILE:-}" ] || return 0
  # Staged beside the lock directory, never in it (see hvl_discard_pending); the rename into it is atomic.
  hvl_meta_tmp="$(dirname "$HVL_LEASE_DIR")/.owner.$(basename "$HVL_LEASE_DIR").tmp.${HVL_SELF_PID:-$$}"
  HVL_PENDING_FILE="$hvl_meta_tmp"
  { grep -v '^job_pid=' "$HVL_META_FILE" 2>/dev/null || true
    printf 'job_pid=%s\n' "$1"
  } > "$hvl_meta_tmp" && mv "$hvl_meta_tmp" "$HVL_META_FILE"
  HVL_PENDING_FILE=''
}

# hvl_run_registering_job <command...>
#
# See the "Public functions" header comment above for the contract. Runs
# "$@" as a plain backgrounded job (no OS-level process-group manipulation --
# see hvl_job_tree_pids for why) and registers its pid in HVL_JOB_PID (a
# shared, non-local variable -- see hvl_cancel_and_release) as well as in
# the lease metadata. Deliberately does NOT install its own INT/TERM traps:
# an earlier version did, saving/restoring the caller's previous trap via
# `trap -p` so it could compose safely with a caller's own outer signal
# handling -- but `trap -p` is a POSIX option dash does not implement
# ("Illegal option -p"), breaking every caller on any host/CI whose /bin/sh
# is dash rather than bash. Trap ownership belongs to the caller instead
# (see hvl_cancel_and_release below), which sidesteps the portability gap
# entirely: nothing here ever needs to query an existing trap.
hvl_run_registering_job() {
  # #2117: the job inherits this run's markers; whatever still holds them once it ends is stopped (Run markers).
  run_marker_begin "${HVL_LABEL:-${1##*/}}"
  "$@" &
  HVL_JOB_PID=$!
  run_marker_detach
  hvl_register_job_pid "$HVL_JOB_PID"
  # #1133 items C/D: an optional side channel (same convention as
  # DURABLE_FAILURE_KIND_FILE) so a caller that wants durable, worktree-
  # local evidence of the real job pid can read it directly off disk while
  # this is still running, independent of whether a lease was ever
  # acquired (HVL_SKIPPED) or of this function's own call stack.
  [ -n "${DURABLE_JOB_PID_FILE:-}" ] && printf '%s\n' "$HVL_JOB_PID" > "$DURABLE_JOB_PID_FILE"

  # #1133 MR6: restore the CALLER's own errexit setting, not unconditionally
  # `set -e`. This function runs as a plain call in the caller's own shell
  # (never a subshell), so any `set` here is global, visible-after-return
  # state. A caller that itself needs `set +e` across this call -- to
  # capture "$?" or write it to a file afterward, e.g.
  # run-durable-test-suite.sh's `--no-lease` path and run-under-host-
  # lease.sh's own trailer -- had that `set +e` silently undone the moment
  # this function returned, because it unconditionally re-enabled errexit
  # here regardless of what the caller had set. Under `set -e`, a function
  # call returning non-zero is itself a triggering command: with errexit
  # forced back on before control returned, the caller's very next
  # statement (its own exit-code capture) never ran. Confirmed directly
  # under both bash and dash with a minimal repro (a backgrounded `false`
  # wrapped exactly this way): the calling script aborted before reaching
  # its own capture line, discovered only because `run-durable-test-
  # suite.sh --no-lease` (used by test:ai-long/ai-playability/perf:durable)
  # left its exit-code file empty on any REAL failure of the wrapped
  # command, corrupting `exit_code=` in the durable `.status` file that
  # this MR's own status view (and the pre-existing read-durable-test-
  # result.sh) both depend on being a clean integer. `test:durable` (the
  # "full" scope) was unaffected: it wraps run-under-host-lease.sh as a
  # separate `sh` process, and `set` state never crosses a process boundary.
  case "$-" in
    *e*) hvl_job_errexit_was_set=1 ;;
    *) hvl_job_errexit_was_set=0 ;;
  esac
  set +e
  wait "$HVL_JOB_PID"
  hvl_job_status=$?
  run_marker_end
  [ "$hvl_job_errexit_was_set" -eq 0 ] || set -e

  HVL_JOB_PID=''
  return "$hvl_job_status"
}

# hvl_cancel_and_release <signal> <exit-code>
#
# The one INT/TERM handler every caller of hvl_run_registering_job should
# install (once, at the top level, spanning every hvl_run_registering_job
# call it makes -- see run-under-host-lease.sh and verify-before-push.sh for
# the pattern). If a job is currently registered (HVL_JOB_PID set by
# hvl_run_registering_job), forwards <signal> to it and every live
# descendant (hvl_job_tree_pids) and waits for it to exit; if no job is
# currently running (e.g. between verify-before-push.sh's two run_phase
# calls), this step is simply skipped. Then releases ownership and exits
# with <exit-code> (130/143 by shell convention), matching what the
# now-removed inline forwarding used to do per-call.
hvl_cancel_and_release() {
  hvl_cancel_signal="$1"
  hvl_cancel_exit_code="$2"
  if [ -n "${HVL_JOB_PID:-}" ]; then
    for hvl_cancel_pid in $(hvl_job_tree_pids "$HVL_JOB_PID"); do
      kill -"$hvl_cancel_signal" "$hvl_cancel_pid" 2>/dev/null || true
    done
    wait "$HVL_JOB_PID" 2>/dev/null || true
  fi
  run_marker_cancel "$hvl_cancel_signal"
  [ -n "${DURABLE_FAILURE_KIND_FILE:-}" ] && printf 'cancelled\n' > "$DURABLE_FAILURE_KIND_FILE"
  hvl_discard_pending
  hvl_cancel_release_slot
  hvl_release
  exit "$hvl_cancel_exit_code"
}

# --- Run markers (#2117) ---------------------------------------------------
#
# Know every process a verification run started, by inheritance, never by name.
#
# A run registers itself in <host scope>/runs/<id>/ (owner record + marker file) and hands its job two markers that
# every descendant inherits:
#   - descriptor RUN_MARKER_FD (7: dash takes only single-digit descriptors), open on the marker file. Shell trees
#     keep it, including system binaries such as /bin/sleep whose environment macOS will not show;
#   - CONQUESTORIA_RUN_ID=<id> in the environment. Node does not pass extra descriptors to its children, so this is
#     what Vitest workers and Playwright browsers carry.
# A process holding either marker of a run is that run's, wherever it was reparented. When a run ends, whatever
# still holds its marker is a leftover: run_marker_end stops exactly those pids and says so. A run whose owner died
# (SIGKILL, a crashed supervisor) cannot clean up; its record stays, and `yarn verify:local:status` reports its
# live holders as orphans (run_marker_orphans). A cancelled run (hvl_cancel_and_release) signals its holders at once
# and discards its record (run_marker_cancel). The record is a run record, not a lease record: no lease judge reads
# it, so it is written as a here-document, outside HVL_RECORD_FIELDS (lease-record-schema.test.sh).
#
# Helpers are total (#1403): under `set -eu` they print nothing and return 0 when a pid or file is gone.
# hvl_run_registering_job and scripts/run-playwright.sh are the two callers (.claude/rules/run-markers.md).

RUN_MARKER_FD=7
RUN_MARKER_GRACE_SECONDS="${RUN_MARKER_GRACE_SECONDS:-2}"

# run_markers_root: the host-wide registry directory, or nothing when there is no host scope (not a git checkout).
run_markers_root() {
  rm_scope="$(hvl_resolve_host_scope_dir 2>/dev/null)" || rm_scope=""
  [ -z "$rm_scope" ] || printf '%s/runs\n' "$rm_scope"
}

# run_marker_field <record-file> <name>
run_marker_field() {
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" 2>/dev/null | sed -n '1p'
}

# run_marker_holders <run-dir>: live pids holding the run's descriptor or environment marker, one per line, sorted.
# A run's owner never holds them past run_marker_detach.
run_marker_holders() {
  rm_dir="$1"
  rm_id="${rm_dir##*/}"
  [ -f "$rm_dir/marker" ] || return 0
  {
    if [ -d /proc/self/fd ]; then
      # One find and one grep for the whole host, never a process per entry: a readlink and a tr per descriptor and
      # environment made every leased job seconds slower on CI (about 1 s a scan against 11 ms). -lname takes a glob,
      # so the marker path's glob characters are escaped. Other users' entries are unreadable and stay silent.
      rm_glob="$(printf '%s' "$rm_dir/marker" | sed 's/[][*?\\]/\\&/g')"
      find /proc/[0-9]*/fd -maxdepth 1 -lname "$rm_glob" 2>/dev/null | sed -n 's|^/proc/\([0-9]*\)/fd/.*|\1|p' || true
      grep -lzxF -- "CONQUESTORIA_RUN_ID=$rm_id" /proc/[0-9]*/environ 2>/dev/null |
        sed -n 's|^/proc/\([0-9]*\)/environ$|\1|p' || true
    else
      if command -v lsof >/dev/null 2>&1; then
        lsof -t -- "$rm_dir/marker" 2>/dev/null || true
      fi
      ps -axE -o pid= -o command= 2>/dev/null |
        awk -v m="CONQUESTORIA_RUN_ID=$rm_id" '{ for (i = 2; i <= NF; i++) if ($i == m) { print $1; break } }' || true
    fi
  } | awk '$1 ~ /^[0-9]+$/' | LC_ALL=C sort -un |
    while read -r rm_p; do
      # A snapshot also catches processes that exit as it is taken; keep the ones still alive.
      if [ -n "$(ps -o pid= -p "$rm_p" 2>/dev/null || true)" ]; then printf '%s\n' "$rm_p"; fi
    done
}

# run_marker_owner_live <run-dir>: the owner is alive and is still the process that registered (start time matches).
run_marker_owner_live() {
  rm_owner_pid="$(run_marker_field "$1/owner" owner_pid)"
  case "$rm_owner_pid" in ''|*[!0-9]*) return 1 ;; esac
  hvl_pid_is_live "$rm_owner_pid" || return 1
  [ "$(ps -o lstart= -p "$rm_owner_pid" 2>/dev/null || true)" = "$(run_marker_field "$1/owner" owner_start)" ]
}

# run_marker_prune <root>: remove records whose owner is gone and which no process holds any more, and the staging
# directories of runs whose owner died while creating one. A record is only ever published complete (run_marker_begin
# renames it into place with its owner record), so a run that is still being created is never judged here: pruning it
# deleted its marker file, and the starting run's `exec 7>>marker` then failed, which kills a POSIX shell outright
# (a silent exit 1 or 2 from a verification run, seen as a CI hook-test failure).
run_marker_prune() {
  [ -d "$1" ] || return 0
  for rm_stale in "$1"/*; do
    [ -d "$rm_stale" ] || continue
    run_marker_owner_live "$rm_stale" && continue
    [ -n "$(run_marker_holders "$rm_stale")" ] && continue
    rm -rf "$rm_stale" 2>/dev/null || true
  done
  for rm_staging in "$1"/.creating.*; do
    [ -d "$rm_staging" ] || continue
    rm_staging_pid="${rm_staging##*/.creating.}"
    rm_staging_pid="${rm_staging_pid%%-*}"
    case "$rm_staging_pid" in ''|*[!0-9]*) continue ;; esac
    hvl_pid_is_live "$rm_staging_pid" && continue
    rm -rf "$rm_staging" 2>/dev/null || true
  done
}

# run_marker_abandon_begin: a step of run_marker_begin failed; remove what it made and register nothing.
run_marker_abandon_begin() {
  rm -rf "${RUN_MARKER_STAGING:-}" 2>/dev/null || true
  RUN_MARKER_STAGING=""
  RUN_MARKER_DIR=""
}

# run_marker_begin <label>: register this shell as a run's owner and put both markers on this shell, so the job it
# starts next inherits them. Call run_marker_detach right after starting the job. Sets RUN_MARKER_DIR (empty when
# the registry is unavailable; every later call then does nothing).
run_marker_begin() {
  RUN_MARKER_DIR=""
  RUN_MARKER_STAGING=""
  RUN_MARKER_SAVED_ID="${CONQUESTORIA_RUN_ID:-}"
  RUN_MARKER_SAVED_DIR="${RUN_MARKER_ACTIVE_DIR:-}"
  rm_root="$(run_markers_root)"
  [ -n "$rm_root" ] || return 0
  mkdir -p "$rm_root" 2>/dev/null || return 0
  run_marker_prune "$rm_root"
  rm_now="$(date +%s)"
  # The real pid of this process, not $$: a supervisor may be a ( ... ) subshell, where $$ is the script's pid.
  # Inline, not in a helper: calling a helper through $( ) would report that substitution's subshell instead.
  rm_owner="$(exec sh -c 'echo "$PPID"')"
  rm_id="$rm_owner-$rm_now-$(od -An -N4 -tu4 /dev/urandom 2>/dev/null | tr -d ' ')"
  # Built under a staging name that run_marker_prune never judges, then renamed into place complete: another run's
  # prune must never see this record without its owner (see run_marker_prune). Both names are set before either
  # exists, so a signal at any step leaves nothing: every cancel path removes both (#1627), and a staging directory
  # whose creator was killed outright is pruned once that pid is gone.
  RUN_MARKER_DIR="$rm_root/$rm_id"
  RUN_MARKER_STAGING="$rm_root/.creating.$rm_id"
  mkdir "$RUN_MARKER_STAGING" 2>/dev/null || { run_marker_abandon_begin; return 0; }
  : > "$RUN_MARKER_STAGING/marker" 2>/dev/null || { run_marker_abandon_begin; return 0; }
  rm_start="$(ps -o lstart= -p "$rm_owner" 2>/dev/null || true)"
  rm_worktree="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
  rm_branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  cat > "$RUN_MARKER_STAGING/owner" 2>/dev/null <<RUN_MARKER_RECORD || { run_marker_abandon_begin; return 0; }
owner_pid=$rm_owner
owner_start=$rm_start
label=$1
worktree=$rm_worktree
branch=$rm_branch
started_at=$rm_now
RUN_MARKER_RECORD
  mv "$RUN_MARKER_STAGING" "$RUN_MARKER_DIR" 2>/dev/null || { run_marker_abandon_begin; return 0; }
  RUN_MARKER_STAGING=""
  # Close first: bash 3.2 keeps an inherited descriptor when told to reopen it, so a nested run would otherwise
  # hand its job the outer run's marker.
  eval "exec $RUN_MARKER_FD>&- $RUN_MARKER_FD>>\"\$RUN_MARKER_DIR/marker\""
  CONQUESTORIA_RUN_ID="$rm_id"
  export CONQUESTORIA_RUN_ID
  RUN_MARKER_ACTIVE_DIR="$RUN_MARKER_DIR"
}

# run_marker_detach: give this shell back the markers it had before run_marker_begin (an enclosing run's, or none),
# once the job has inherited the new ones.
run_marker_detach() {
  [ -n "${RUN_MARKER_DIR:-}" ] || return 0
  if [ -n "$RUN_MARKER_SAVED_DIR" ] && [ -f "$RUN_MARKER_SAVED_DIR/marker" ]; then
    eval "exec $RUN_MARKER_FD>&- $RUN_MARKER_FD>>\"\$RUN_MARKER_SAVED_DIR/marker\""
  else
    eval "exec $RUN_MARKER_FD>&-"
  fi
  if [ -n "$RUN_MARKER_SAVED_ID" ]; then
    CONQUESTORIA_RUN_ID="$RUN_MARKER_SAVED_ID"
    export CONQUESTORIA_RUN_ID
  else
    unset CONQUESTORIA_RUN_ID
  fi
  RUN_MARKER_ACTIVE_DIR="$RUN_MARKER_SAVED_DIR"
}

# run_marker_end: the job is over. Whatever still holds this run's marker after a short grace is a leftover: name
# it on stderr, stop exactly those pids (TERM, then KILL), and remove the record.
run_marker_end() {
  [ -n "${RUN_MARKER_DIR:-}" ] || return 0
  rm_now="$(date +%s)"
  rm_deadline=$(( ${rm_now:-0} + RUN_MARKER_GRACE_SECONDS ))
  rm_left="$(run_marker_holders "$RUN_MARKER_DIR")"
  while [ -n "$rm_left" ]; do
    rm_now="$(date +%s)"
    [ -n "$rm_now" ] && [ "$rm_now" -lt "$rm_deadline" ] || break
    sleep 0.2
    rm_left="$(run_marker_holders "$RUN_MARKER_DIR")"
  done
  if [ -n "$rm_left" ]; then
    echo "run-markers: $(run_marker_field "$RUN_MARKER_DIR/owner" label) left processes running after it finished; stopping them:" >&2
    for rm_p in $rm_left; do
      printf '  %s\n' "$(ps -o pid=,command= -p "$rm_p" 2>/dev/null | cut -c1-200 || true)" >&2
      kill -TERM "$rm_p" 2>/dev/null || true
    done
    sleep 0.5
    for rm_p in $rm_left; do kill -KILL "$rm_p" 2>/dev/null || true; done
  fi
  rm -rf "$RUN_MARKER_DIR" 2>/dev/null || true
  RUN_MARKER_DIR=""
}

# run_marker_cancel <signal>: the run was interrupted (hvl_cancel_and_release). Send <signal> to whatever still holds
# its marker, without a grace, and discard the record. This shell lets go of the marker first: until run_marker_detach
# it is a holder itself, and signalling itself from its own handler starts the handler again inside itself, which dash
# only ends at its recursion limit, minutes later, with exit 2. Closed, not restored as run_marker_detach does: the
# caller is about to exit.
run_marker_cancel() {
  [ -n "${RUN_MARKER_DIR:-}" ] || return 0
  eval "exec $RUN_MARKER_FD>&-"
  for rm_p in $(run_marker_holders "$RUN_MARKER_DIR"); do kill -"$1" "$rm_p" 2>/dev/null || true; done
  rm -rf "$RUN_MARKER_DIR" "${RUN_MARKER_STAGING:-}" 2>/dev/null || true
  RUN_MARKER_STAGING=""
  RUN_MARKER_DIR=""
}

# run_marker_orphans: one tab-separated line per live process of a run whose owner is gone:
#   <pid>\t<elapsed>\t<cpu time>\t<label>\t<worktree>\t<branch>\t<command>
run_marker_orphans() {
  rm_root="$(run_markers_root)"
  [ -n "$rm_root" ] && [ -d "$rm_root" ] || return 0
  for rm_run in "$rm_root"/*; do
    [ -d "$rm_run" ] || continue
    run_marker_owner_live "$rm_run" && continue
    for rm_p in $(run_marker_holders "$rm_run"); do
      rm_ps="$(ps -o etime=,time=,command= -p "$rm_p" 2>/dev/null || true)"
      [ -n "$rm_ps" ] || continue
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$rm_p" \
        "$(printf '%s' "$rm_ps" | awk '{ print $1 }')" "$(printf '%s' "$rm_ps" | awk '{ print $2 }')" \
        "$(run_marker_field "$rm_run/owner" label)" "$(run_marker_field "$rm_run/owner" worktree)" \
        "$(run_marker_field "$rm_run/owner" branch)" \
        "$(printf '%s' "$rm_ps" | awk '{ $1 = ""; $2 = ""; sub(/^ +/, ""); print }' | cut -c1-160)"
    done
  done
}
