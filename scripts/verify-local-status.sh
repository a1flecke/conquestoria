#!/bin/sh
# yarn verify:local:status -- one agent/human-facing view of every tracked
# heavyweight verification class on this host (#1133 P2 / MR6).
#
# Usage:
#   verify-local-status.sh [--json] [--watch [seconds]]
#
# Owned jobs come from durable files and the scheduler's own database. Unattributed
# process hints are reported separately and never authorize cleanup.
#   - any active build markers (<scope>/activity/build-*);
#   - each of the four durable scopes (full, ai-long, ai-playability, perf)
#     in this worktree;
#   - any live durable runs across all other worktrees on this host;
#   - orphaned processes of verification runs whose supervisor is gone (#2117: by inherited run markers, not ps
#     name matching; read-only);
#   - the scheduler's active and waiting jobs, with each waiter's reason (verification-supervisor.py --status).

set -eu

output_mode=text
watch_interval=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --json)
      output_mode=json
      shift
      ;;
    --watch)
      watch_interval=2
      shift
      if [ "$#" -gt 0 ]; then
        case "$1" in
          [0-9]*)
            watch_interval="$1"
            shift
            ;;
        esac
      fi
      ;;
    -h|--help)
      echo 'Usage: verify-local-status.sh [--json] [--watch [seconds]]' >&2
      exit 0
      ;;
    *)
      echo "Usage: verify-local-status.sh [--json] [--watch [seconds]]" >&2
      exit 2
      ;;
  esac
done

script_dir="$(cd "$(dirname "$0")" && pwd)"
# Fail fast and clearly if this isn't a git checkout.
git -C "$script_dir" rev-parse --show-toplevel > /dev/null
# shellcheck source=./host-verification-lease.sh
. "$script_dir/host-verification-lease.sh"

json_esc() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\n\r\t' '   '
}

print_row() {
  # print_row <state> <command-or-scope> <detail>
  printf '%-9s %-20s %s\n' "$1" "$2" "$3"
}

render_text() {
  now="$(hvl_now)"

  echo '--- active builds (host-wide) ---'
  if [ -n "${CI:-}" ]; then
    echo '(not tracked on CI)'
  else
    hvl_status_scope_dir="$(hvl_resolve_host_scope_dir)" || hvl_status_scope_dir=""
    # Active build markers (run-verified-build.sh).
    if [ -n "$hvl_status_scope_dir" ] && [ -d "$hvl_status_scope_dir/activity" ]; then
      for act_f in "$hvl_status_scope_dir/activity"/build-*; do
        [ -f "$act_f" ] || continue
        b_rec="$(hvl_owner_read "$act_f")"
        b_pid="$(hvl_record_field "$b_rec" pid)"
        if [ -n "$b_pid" ] && hvl_pid_is_live "$b_pid"; then
          b_cmd="$(hvl_record_field "$b_rec" command)"
          b_wt="$(hvl_record_field "$b_rec" worktree)"
          b_agent="$(hvl_record_field "$b_rec" agent)"
          b_branch="$(hvl_record_field "$b_rec" branch)"
          b_at="$(hvl_record_field "$b_rec" started_at)"
          case "$b_at" in ''|*[!0-9]*) b_at="$now" ;; esac
          b_elapsed=$(( now - b_at ))
          print_row ACTIVE "${b_cmd:-build}" "worktree=${b_wt:-?} elapsed=${b_elapsed}s pid=$b_pid agent=${b_agent:-unknown} branch=${b_branch:-?}"
        fi
      done
    fi
  fi

  echo ''
  echo '--- durable scopes (this worktree) ---'
  for scope in full ai-long ai-playability perf; do
    scope_out="$(sh "$script_dir/read-durable-test-result.sh" "$scope" 2>&1 || true)"
    scope_status_line="$(printf '%s\n' "$scope_out" | sed -n '1p')"
    scope_status="${scope_status_line#STATUS: }"
    scope_detail="$(printf '%s\n' "$scope_out" | sed -n '2p')"
    case "$scope_status" in
      active) scope_state=RUNNING ;;
      passed) scope_state=DONE ;;
      failed) scope_state=DONE ;;
      abandoned) scope_state=ABANDONED ;;
      mismatched) scope_state=STALE ;;
      *) scope_state=NONE ;;
    esac
    print_row "$scope_state" "$scope" "$scope_detail"
  done

  # Cross-worktree live durable runs (fast check: only touches existing worktrees with a .running file).
  host_runs_header_printed=0
  git -C "$script_dir" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p' | while IFS= read -r wt_path; do
    [ -d "$wt_path/.verification" ] || continue
    for scope in full ai-long ai-playability perf; do
      rf="$wt_path/.verification/$scope-suite.running"
      [ -f "$rf" ] || continue
      r_rec="$(hvl_owner_read "$rf")"
      r_pid="$(hvl_record_field "$r_rec" pid)"
      case "$r_pid" in ''|*[!0-9]*) continue ;; esac
      hvl_pid_is_live "$r_pid" || continue
      if [ "$host_runs_header_printed" -eq 0 ]; then
        echo ''
        echo '--- active worktree runs (host-wide) ---'
        host_runs_header_printed=1
      fi
      r_agent="$(hvl_record_field "$r_rec" agent)"
      r_branch="$(hvl_record_field "$r_rec" branch)"
      r_started="$(hvl_record_field "$r_rec" started_at)"
      [ -n "$r_branch" ] || r_branch="$(hvl_detect_branch "$wt_path")"
      [ -n "$r_agent" ] || r_agent="$(hvl_detect_agent "$wt_path" "$r_branch")"
      print_row RUNNING "$scope" "worktree=$wt_path pid=$r_pid agent=$r_agent branch=$r_branch started_at=${r_started:-?}"
    done
  done

  # #2117: live processes of runs whose supervisor is gone, found by the markers they inherited (Run markers in
  # host-verification-lease.sh), never by name. Reported only; stop one by its pid.
  orphan_rows="$(run_marker_orphans)"
  if [ -n "$orphan_rows" ]; then
    echo ''
    echo '--- orphaned verification processes (host-wide; stop one only by its pid) ---'
    printf '%s\n' "$orphan_rows" | while IFS='	' read -r o_pid o_elapsed o_cpu o_label o_wt o_branch o_cmd; do
      print_row ORPHAN "${o_label:-run}" "pid=$o_pid elapsed=$o_elapsed cpu=$o_cpu label=${o_label:-?} worktree=${o_wt:-?} branch=${o_branch:-?} command=$o_cmd"
    done
  fi
}

render_json() {
  now="$(hvl_now)"
  disabled=false
  if [ -n "${CI:-}" ]; then
    disabled=true
  fi
  printf '{"timestamp":%s,"disabled":%s' "$now" "$disabled"
  if [ "$disabled" = true ]; then
    printf ',"builds":[],"orphans":[]}\n'
    return 0
  fi

  hvl_status_scope_dir="$(hvl_resolve_host_scope_dir)" || hvl_status_scope_dir=""

  # Active builds
  printf ',"builds":['
  if [ -n "$hvl_status_scope_dir" ] && [ -d "$hvl_status_scope_dir/activity" ]; then
    act_first=1
    for act_f in "$hvl_status_scope_dir/activity"/build-*; do
      [ -f "$act_f" ] || continue
      b_rec="$(hvl_owner_read "$act_f")"
      b_pid="$(hvl_record_field "$b_rec" pid)"
      if [ -n "$b_pid" ] && hvl_pid_is_live "$b_pid"; then
        b_at="$(hvl_record_field "$b_rec" started_at)"
        case "$b_at" in ''|*[!0-9]*) b_at="$now" ;; esac
        [ "$act_first" -eq 1 ] || printf ','
        act_first=0
        printf '{"pid":%s,"command":"%s","agent":"%s","branch":"%s","worktree":"%s","elapsed_s":%s}' \
          "$b_pid" \
          "$(json_esc "$(hvl_record_field "$b_rec" command)")" \
          "$(json_esc "$(hvl_record_field "$b_rec" agent)")" \
          "$(json_esc "$(hvl_record_field "$b_rec" branch)")" \
          "$(json_esc "$(hvl_record_field "$b_rec" worktree)")" \
          "$((now - b_at))"
      fi
    done
  fi
  printf '],"orphans":['
  orphan_first=1
  run_marker_orphans | while IFS='	' read -r o_pid o_elapsed o_cpu o_label o_wt o_branch o_cmd; do
    [ "$orphan_first" -eq 1 ] || printf ','
    orphan_first=0
    printf '{"pid":%s,"elapsed":"%s","cpu":"%s","label":"%s","worktree":"%s","branch":"%s","command":"%s"}' \
      "$o_pid" "$(json_esc "$o_elapsed")" "$(json_esc "$o_cpu")" "$(json_esc "$o_label")" "$(json_esc "$o_wt")" \
      "$(json_esc "$o_branch")" "$(json_esc "$o_cmd")"
  done
  printf ']'
  if [ -f "$script_dir/verification-supervisor.py" ]; then
    printf ',"admission":'
    python3 -B "$script_dir/verification-supervisor.py" --status --json
  fi
  printf '}\n'
}

render_once() {
  if [ "$output_mode" = json ]; then
    render_json
  else
    render_text
    if [ -f "$script_dir/verification-supervisor.py" ]; then
      python3 -B "$script_dir/verification-supervisor.py" --status
    fi
  fi
}

if [ "$watch_interval" -gt 0 ]; then
  trap 'exit 0' INT TERM
  while :; do
    printf '\033[H\033[2J'
    echo "Conquestoria local CI status ($(date '+%H:%M:%S'); refresh ${watch_interval}s, Ctrl-C to stop)"
    echo ''
    render_once
    sleep "$watch_interval"
  done
else
  render_once
fi
