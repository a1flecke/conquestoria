#!/bin/sh
# Shared shell helpers of the local verification scripts: who owns a lock or a run, how a job is started, found and
# cancelled, and which processes a run left behind.
#
# This file decides nothing about WHEN a job may run. The one local admission authority is the Python scheduler
# (scripts/verification-supervisor.py with verification_policy.py and verification_budget.py, #2166). The shell mutex
# and capacity lanes that used to live here (#892, #1133, #1166) were removed in #2003; the file keeps its name because
# every worktree's scripts source it.
#
# It only defines functions and has no side effects when sourced. Groups:
#   - process identity: hvl_pid_is_live, hvl_start_marker, hvl_job_tree_pids;
#   - owner records: claim and reclaim a lock directory without races (the worktree's durable lock);
#   - agent and branch detection for run records;
#   - hvl_resolve_host_scope_dir: the per-user, per-clone directory for run and build markers;
#   - hvl_run_registering_job / hvl_cancel_and_release: run one job so that a signal reaches its whole tree;
#   - run markers (#2117): stop a run's leftovers, report orphans.
#
# Environment:
#   HOST_VERIFICATION_LEASE_ROOT  A path whose PARENT replaces the default host scope directory. Every hook test sets
#                                 it, so a test never touches the real host's markers.
#   DURABLE_JOB_PID_FILE          hvl_run_registering_job writes the job's pid here as soon as it is known.
#   DURABLE_FAILURE_KIND_FILE     hvl_cancel_and_release writes `cancelled` here.
#   HVL_LABEL                     The run's name in its marker record (default: the command's name).

hvl_now() {
  date +%s
}

# Portable "process start identity" -- pairs with a PID to defend against
# PID reuse (see hvl_record_is_live). `ps -o lstart=` is supported by both GNU and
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
  # A failed `kill -0` is not proof of death: kill(2) returns EPERM for a live process the caller may not signal, for
  # example across a sandbox boundary that still allows a process listing (#1133: status run inside Codex's sandbox
  # reported two live runs as gone). `ps -p` needs only read access, so ask it before concluding "not live". A PID
  # namespace that hides foreign processes from `ps` too stays a known limit.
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
  # An agent sandbox on macOS refuses to run `ps` at all (it is setuid), which used to read as "no descendants": a cancel
  # signalled the top pid and orphaned the rest. `pgrep -P` answers the same question, by parent pid, without setuid.
  hvl_tree_result="$1"
  hvl_tree_frontier="$1"
  while [ -n "$hvl_tree_frontier" ]; do
    hvl_tree_next=""
    for hvl_tree_p in $hvl_tree_frontier; do
      if [ -n "$hvl_snapshot" ]; then
        hvl_tree_kids="$(printf '%s\n' "$hvl_snapshot" | awk -v p="$hvl_tree_p" '$2==p{print $1}')"
      else
        hvl_tree_kids="$(pgrep -P "$hvl_tree_p" 2>/dev/null || true)"
      fi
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

# hvl_can_list_processes: 0 when hvl_job_tree_pids can really see descendants here (through `ps` or `pgrep`). A caller about
# to report "stopped" must ask: with neither, a tree of one pid means "unknown", not "no children".
hvl_can_list_processes() {
  [ -n "$(ps -eo pid=,ppid= 2>/dev/null || true)" ] || pgrep -f . >/dev/null 2>&1
}

# hvl_job_pid_runs <pid> <ERE>: 0 when that recorded pid's command line matches. It verifies one known pid (pid reuse);
# it never selects a process by name.
hvl_job_pid_runs() {
  hvl_job_pid_is_live "$1" || return 1
  hvl_runs_cmd="$(ps -o command= -p "$1" 2>/dev/null || true)"
  if [ -n "$hvl_runs_cmd" ]; then
    printf '%s\n' "$hvl_runs_cmd" | grep -Eq -- "$2"
  else
    pgrep -f -- "$2" 2>/dev/null | grep -qx -- "$1"
  fi
}

hvl_job_pid_is_live() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
  esac
  hvl_pid_is_live "$1"
}

# --- Owner records: claim and reclaim without ABA (#1612) --------------------
#
# The worktree durable lock (run-durable-test-suite.sh, `<scope>-suite.lock/pid`) is a directory whose owner file names
# the holder. Two rules keep "at most one holder" true under every interleaving, not just the likely ones:
#
# 1. The owner file IS the ownership, and it appears complete and exclusively (hvl_owner_claim): the record is
#    written to a private staging file in the same directory and then hard-linked to the owner name. link(2) fails
#    when the name exists, so one claimer wins, and no reader can see a half-written record. The old claim was a
#    `mkdir` followed by a separate write, which left an owner-less window that waiters had to guess about.
# 2. A record judged abandoned is removed only by hvl_owner_reclaim, never by name. The old code read the record,
#    judged its owner dead, and then ran `rm owner; rmdir dir` -- deleting whatever was there by then. When the
#    judged owner released and a new holder claimed the same name in between, the waiter deleted the live holder's
#    record and won the lock itself: two holders of one lock (#1612). hvl_owner_reclaim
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

# hvl_record_field <record> <key>: one field of a record already read, so every field comes from one snapshot. TOTAL.
hvl_record_field() {
  { printf '%s\n' "$1" | sed -n "s/^$2=//p" | head -n 1; } || true
}

# hvl_record_is_live <record>: 0 when the recorded process is still the one that wrote the record, or when that
# cannot be disproved. A missing or unreadable start marker is not proof of PID reuse (ps can fail under load or be
# denied by a sandbox), so only a live pid with a DIFFERENT readable marker counts as reused.
hvl_record_is_live() {
  hvl_rl_pid="$(hvl_record_field "$1" pid)"
  case "$hvl_rl_pid" in ''|*[!0-9]*) return 1 ;; esac
  hvl_pid_is_live "$hvl_rl_pid" || return 1
  hvl_rl_marker="$(hvl_record_field "$1" start_marker)"
  [ -n "$hvl_rl_marker" ] || return 0
  hvl_rl_current="$(hvl_start_marker "$hvl_rl_pid")"
  [ -z "$hvl_rl_current" ] || [ "$hvl_rl_current" = "$hvl_rl_marker" ]
}

# A lock directory holds its owner record and nothing else (#1627 follow-up). Every file this library stages on the way to
# writing one -- a claim's record, a reclaim token -- lives in the lock directory's PARENT and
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

# Portable, stable hash of $1 (used to key a directory name). Tries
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
# Prints the per-user, per-clone directory for host-wide verification records: run markers (runs/), active build
# markers (activity/) and dev-server records.
#
# It is never inside `.git`: Codex's default sandbox protects `.git` (and a linked worktree's resolved gitdir)
# read-only, so nothing there is writable for one of the agent runtimes this repo supports (#1133). It is a temp path
# keyed by:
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
  # The override names a path inside the scope directory, so the scope is its parent. A test fixture's script then needs
  # no git checkout around $0.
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
    echo 'ERROR: could not resolve the git common directory for the host scope directory.' >&2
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

# hvl_run_registering_job <command...>
#
# Runs "$@" as a background job, records its pid in HVL_JOB_PID (and DURABLE_JOB_PID_FILE), waits for it and returns
# its status. The job is a plain child, never its own process group (see hvl_job_tree_pids). Installs no traps: the
# caller owns them (hvl_cancel_and_release), because restoring a caller's trap needs `trap -p`, which dash lacks.
hvl_run_registering_job() {
  # #2117: the job inherits this run's markers; whatever still holds them once it ends is stopped (Run markers).
  run_marker_begin "${HVL_LABEL:-${1##*/}}"
  "$@" &
  HVL_JOB_PID=$!
  run_marker_detach
  # Durable evidence of the real job's pid, readable while it runs (#1133).
  [ -n "${DURABLE_JOB_PID_FILE:-}" ] && printf '%s\n' "$HVL_JOB_PID" > "$DURABLE_JOB_PID_FILE"

  # Restore the CALLER's errexit setting, never a plain `set -e`: this runs in the caller's own shell, and a caller that
  # used `set +e` to capture the status would otherwise abort before its next line and record no exit code (#1133 MR6,
  # tests/hooks/run-durable-test-suite.test.sh).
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
# The INT/TERM handler a caller of hvl_run_registering_job installs once, at the top level. Forwards <signal> to the
# running job and every live descendant (hvl_job_tree_pids), waits for the job, stops whatever still holds the run's
# marker, discards files a claim was staging, and exits <exit-code> (130/143). Locks the caller holds are released by the
# caller's own EXIT trap.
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
# and discards its record (run_marker_cancel).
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
      # environment made every job seconds slower on CI (about 1 s a scan against 11 ms). -lname takes a glob,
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
