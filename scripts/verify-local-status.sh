#!/bin/sh
# yarn verify:local:status -- one agent/human-facing view of every tracked
# heavyweight verification class on this host (#1133 P2 / MR6).
#
# Usage:
#   verify-local-status.sh [--json] [--watch [seconds]]
#
# Owned jobs come from durable files and lease/budget records. Unattributed
# process hints are reported separately and never authorize cleanup.
#   - the host-wide mutex's current holder (if any) and FIFO-ordered waiters;
#   - the ai-long singleton mutex's holder and FIFO-ordered waiters (#1166);
#   - each host capacity lane's (#1166: foreground / background) current
#     holders and FIFO-ordered waiters, tagged lane=<lane>, agent=<agent>,
#     branch=<branch>, pos=<k>/<N>, plus an in-use/capacity line per lane;
#   - any active build markers (<scope>/activity/build-*);
#   - each of the four durable scopes (full, ai-long, ai-playability, perf)
#     in this worktree;
#   - any live durable runs across all other worktrees on this host;
#   - orphaned processes of verification runs whose supervisor is gone (#2117: by inherited run markers, not ps
#     name matching; read-only).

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

# Read-side fallback for legacy records written by older/unrebased worktrees
# that predate agent=/branch= metadata. Never reads the observer's own env.
resolve_branch() {
  rb_val="$1"
  rb_wt="$2"
  if [ -n "$rb_val" ] && [ "$rb_val" != '?' ] && [ "$rb_val" != unknown ]; then
    printf '%s\n' "$rb_val"
    return 0
  fi
  if [ -n "$rb_wt" ] && [ -d "$rb_wt" ]; then
    hvl_detect_branch "$rb_wt"
    return 0
  fi
  printf '?\n'
}

resolve_agent() {
  ra_val="$1"
  ra_wt="$2"
  ra_br="$3"
  if [ -n "$ra_val" ] && [ "$ra_val" != unknown ]; then
    printf '%s\n' "$ra_val"
    return 0
  fi
  hvl_infer_agent_from_worktree "$ra_wt" "$ra_br"
}

# collect_waiting_sorted <waiting-dir> <now> [default-lane]
# Prints live waiting records sorted by (effective_priority, FIFO ticket) as tab-separated lines:
#   <sort_key>\t<eff_prio>\t<pid>\t<cmd>\t<agent>\t<branch>\t<worktree>\t<waited>
collect_waiting_sorted() {
  cw_dir="$1"
  cw_now="$2"
  cw_default_lane="${3:-background}"
  [ -d "$cw_dir" ] || return 0
  cw_tmp="$(mktemp)"
  for cw_f in "$cw_dir"/*; do
    [ -f "$cw_f" ] || continue
    cw_rec="$(hvl_owner_read "$cw_f")"
    cw_pid="$(hvl_record_field "$cw_rec" pid)"
    case "$cw_pid" in ''|*[!0-9]*) continue ;; esac
    hvl_pid_is_live "$cw_pid" || continue
    cw_cmd="$(hvl_record_field "$cw_rec" command)"
    cw_wt="$(hvl_record_field "$cw_rec" worktree)"
    cw_lane="$(hvl_record_field "$cw_rec" lane)"
    [ -n "$cw_lane" ] || cw_lane="$cw_default_lane"
    cw_branch="$(resolve_branch "$(hvl_record_field "$cw_rec" branch)" "$cw_wt")"
    cw_agent="$(resolve_agent "$(hvl_record_field "$cw_rec" agent)" "$cw_wt" "$cw_branch")"
    cw_at="$(hvl_record_field "$cw_rec" wait_started_at)"
    case "$cw_at" in ''|*[!0-9]*) cw_at="$cw_now" ;; esac
    cw_waited=$(( cw_now - cw_at ))
    [ "$cw_waited" -ge 0 ] || cw_waited=0
    cw_ticket="$(hvl_record_field "$cw_rec" ticket)"
    if [ -z "$cw_ticket" ]; then
      cw_ticket="$(printf '%010d' "$cw_at")"
    fi
    cw_base_prio="$(hvl_record_field "$cw_rec" priority)"
    if [ -z "$cw_base_prio" ]; then
      cw_base_prio="$(hvl_command_priority "$cw_lane" "${cw_cmd:-budget}")"
    fi
    cw_eff_prio="$(hvl_effective_priority "$cw_base_prio" "$cw_at" "$cw_now")"
    printf '%s-%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
      "$cw_eff_prio" "$cw_ticket" "$cw_eff_prio" "$cw_pid" "${cw_cmd:-}" "$cw_agent" "$cw_branch" "${cw_wt:-?}" "$cw_waited" >> "$cw_tmp"
  done
  LC_ALL=C sort "$cw_tmp"
  rm -f "$cw_tmp"
}

render_text() {
  now="$(hvl_now)"

  echo '--- host-wide coordination ---'
  if [ -n "${CI:-}" ] || [ -n "${HOST_VERIFICATION_LEASE_DISABLE:-}" ]; then
    echo '(disabled: CI or HOST_VERIFICATION_LEASE_DISABLE is set)'
  else
    hvl_status_root="$(hvl_resolve_root)" || hvl_status_root=""
    mutex_active=0
    if [ -n "$hvl_status_root" ]; then
      mutex_owner="$hvl_status_root/active/owner"
      if [ -f "$mutex_owner" ]; then
        m_rec="$(hvl_owner_read "$mutex_owner")"
        m_pid="$(hvl_record_field "$m_rec" pid)"
        if [ -n "$m_pid" ] && hvl_pid_is_live "$m_pid"; then
          mutex_active=1
          m_cmd="$(hvl_record_field "$m_rec" command)"
          m_wt="$(hvl_record_field "$m_rec" worktree)"
          m_branch="$(resolve_branch "$(hvl_record_field "$m_rec" branch)" "$m_wt")"
          m_agent="$(resolve_agent "$(hvl_record_field "$m_rec" agent)" "$m_wt" "$m_branch")"
          m_at="$(hvl_record_field "$m_rec" acquired_at)"
          case "$m_at" in ''|*[!0-9]*) m_at="$now" ;; esac
          m_elapsed=$(( now - m_at ))
          m_job_pid="$(hvl_record_field "$m_rec" job_pid)"
          m_detail="worktree=${m_wt:-?} elapsed=${m_elapsed}s pid=$m_pid"
          [ -z "$m_job_pid" ] || m_detail="$m_detail job_pid=$m_job_pid"
          m_detail="$m_detail agent=$m_agent branch=$m_branch"
          print_row ACTIVE "${m_cmd:-lease}" "$m_detail"
        fi
      fi
      m_wait_rows="$(collect_waiting_sorted "$hvl_status_root/waiting" "$now" foreground)"
      if [ -n "$m_wait_rows" ]; then
        m_wait_total="$(printf '%s\n' "$m_wait_rows" | wc -l | tr -d ' ')"
        m_wait_idx=0
        printf '%s\n' "$m_wait_rows" | while IFS='	' read -r _t w_prio w_pid w_cmd w_agent w_branch w_wt w_waited; do
          m_wait_idx=$((m_wait_idx + 1))
          print_row QUEUED "${w_cmd:-lease}" "worktree=${w_wt:-?} waited=${w_waited}s pid=$w_pid pos=${m_wait_idx}/${m_wait_total} prio=P${w_prio} agent=$w_agent branch=$w_branch"
        done
      fi
    fi
    [ "$mutex_active" -eq 1 ] || echo 'push-verification lease: idle'

    hvl_status_scope_dir="$(hvl_resolve_host_scope_dir)" || hvl_status_scope_dir=""

    # #1166: the ai-long singleton mutex (a collision lock, not capacity).
    if [ -n "$hvl_status_scope_dir" ]; then
      ai_long_root="$hvl_status_scope_dir/ai-long-horizon-lease"
      ai_long_owner="$ai_long_root/active/owner"
      ai_long_active=0
      if [ -f "$ai_long_owner" ]; then
        a_rec="$(hvl_owner_read "$ai_long_owner")"
        a_pid="$(hvl_record_field "$a_rec" pid)"
        if [ -n "$a_pid" ] && hvl_pid_is_live "$a_pid"; then
          ai_long_active=1
          a_wt="$(hvl_record_field "$a_rec" worktree)"
          a_branch="$(resolve_branch "$(hvl_record_field "$a_rec" branch)" "$a_wt")"
          a_agent="$(resolve_agent "$(hvl_record_field "$a_rec" agent)" "$a_wt" "$a_branch")"
          a_at="$(hvl_record_field "$a_rec" acquired_at)"
          case "$a_at" in ''|*[!0-9]*) a_at="$now" ;; esac
          a_detail="worktree=${a_wt:-?} elapsed=$(( now - a_at ))s pid=$a_pid agent=$a_agent branch=$a_branch"
          print_row ACTIVE ai-long-mutex "$a_detail"
        fi
      fi
      a_wait_rows="$(collect_waiting_sorted "$ai_long_root/waiting" "$now" background)"
      if [ -n "$a_wait_rows" ]; then
        a_wait_total="$(printf '%s\n' "$a_wait_rows" | wc -l | tr -d ' ')"
        a_wait_idx=0
        printf '%s\n' "$a_wait_rows" | while IFS='	' read -r _t w_prio w_pid _w_cmd w_agent w_branch w_wt w_waited; do
          a_wait_idx=$((a_wait_idx + 1))
          print_row QUEUED ai-long-mutex "worktree=${w_wt:-?} waited=${w_waited}s pid=$w_pid pos=${a_wait_idx}/${a_wait_total} prio=P${w_prio} agent=$w_agent branch=$w_branch"
        done
      fi
      [ "$ai_long_active" -eq 1 ] || echo 'ai-long singleton lease: idle'
    fi

    # #1166: host capacity is two non-borrowable lanes.
    for lane in foreground background; do
      lane_max="$(hvl_lane_capacity "$lane")"
      lane_in_use=0
      if [ -n "$hvl_status_scope_dir" ]; then
        budget_dir="$(hvl_lane_budget_dir "$hvl_status_scope_dir" "$lane")"
        for slot_dir in "$budget_dir"/slot-*; do
          slot_owner="$slot_dir/owner"
          [ -f "$slot_owner" ] || continue
          s_rec="$(hvl_owner_read "$slot_owner")"
          s_pid="$(hvl_record_field "$s_rec" pid)"
          if [ -n "$s_pid" ] && hvl_pid_is_live "$s_pid"; then
            lane_in_use=$((lane_in_use + 1))
            s_cmd="$(hvl_record_field "$s_rec" command)"
            s_wt="$(hvl_record_field "$s_rec" worktree)"
            s_branch="$(resolve_branch "$(hvl_record_field "$s_rec" branch)" "$s_wt")"
            s_agent="$(resolve_agent "$(hvl_record_field "$s_rec" agent)" "$s_wt" "$s_branch")"
            s_origin="$(hvl_record_field "$s_rec" origin)"
            s_at="$(hvl_record_field "$s_rec" acquired_at)"
            case "$s_at" in ''|*[!0-9]*) s_at="$now" ;; esac
            s_elapsed=$(( now - s_at ))
            s_detail="lane=$lane worktree=${s_wt:-?} elapsed=${s_elapsed}s pid=$s_pid slot=${slot_dir##*/slot-} agent=$s_agent branch=$s_branch"
            [ -z "$s_origin" ] || s_detail="$s_detail origin=$s_origin"
            print_row ACTIVE "${s_cmd:-budget}" "$s_detail"
          fi
        done
        b_wait_rows="$(collect_waiting_sorted "$budget_dir/waiting" "$now" "$lane")"
        if [ -n "$b_wait_rows" ]; then
          b_wait_total="$(printf '%s\n' "$b_wait_rows" | wc -l | tr -d ' ')"
          b_wait_idx=0
          printf '%s\n' "$b_wait_rows" | while IFS='	' read -r _t w_prio w_pid w_cmd w_agent w_branch w_wt w_waited; do
            b_wait_idx=$((b_wait_idx + 1))
            print_row QUEUED "${w_cmd:-budget}" "lane=$lane worktree=${w_wt:-?} waited=${w_waited}s pid=$w_pid pos=${b_wait_idx}/${b_wait_total} prio=P${w_prio} agent=$w_agent branch=$w_branch"
          done
        fi
      fi
      echo "$lane capacity: $lane_in_use/$lane_max slots in use"
    done

    # Active build markers (lightweight visibility into ungated tsc/vite builds).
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
  if [ -n "${CI:-}" ] || [ -n "${HOST_VERIFICATION_LEASE_DISABLE:-}" ]; then
    disabled=true
  fi
  printf '{"timestamp":%s,"disabled":%s' "$now" "$disabled"
  if [ "$disabled" = true ]; then
    printf ',"lanes":{},"builds":[],"orphans":[]}\n'
    return 0
  fi

  hvl_status_root="$(hvl_resolve_root)" || hvl_status_root=""
  hvl_status_scope_dir="$(hvl_resolve_host_scope_dir)" || hvl_status_scope_dir=""

  # Publication mutex
  printf ',"publication_mutex":{'
  m_active_json='null'
  if [ -n "$hvl_status_root" ] && [ -f "$hvl_status_root/active/owner" ]; then
    m_rec="$(hvl_owner_read "$hvl_status_root/active/owner")"
    m_pid="$(hvl_record_field "$m_rec" pid)"
    if [ -n "$m_pid" ] && hvl_pid_is_live "$m_pid"; then
      m_at="$(hvl_record_field "$m_rec" acquired_at)"
      case "$m_at" in ''|*[!0-9]*) m_at="$now" ;; esac
      m_wt_j="$(hvl_record_field "$m_rec" worktree)"
      m_br_j="$(resolve_branch "$(hvl_record_field "$m_rec" branch)" "$m_wt_j")"
      m_ag_j="$(resolve_agent "$(hvl_record_field "$m_rec" agent)" "$m_wt_j" "$m_br_j")"
      m_active_json="$(printf '{"pid":%s,"command":"%s","agent":"%s","branch":"%s","worktree":"%s","elapsed_s":%s}' \
        "$m_pid" \
        "$(json_esc "$(hvl_record_field "$m_rec" command)")" \
        "$(json_esc "$m_ag_j")" \
        "$(json_esc "$m_br_j")" \
        "$(json_esc "$m_wt_j")" \
        "$((now - m_at))")"
    fi
  fi
  printf '"active":%s,"queued":[' "$m_active_json"
  if [ -n "$hvl_status_root" ]; then
    m_rows="$(collect_waiting_sorted "$hvl_status_root/waiting" "$now" foreground)"
    if [ -n "$m_rows" ]; then
      m_first=1
      m_pos=0
      printf '%s\n' "$m_rows" | while IFS='	' read -r _t w_prio w_pid w_cmd w_agent w_branch w_wt w_waited; do
        m_pos=$((m_pos + 1))
        [ "$m_first" -eq 1 ] || printf ','
        m_first=0
        printf '{"pos":%s,"priority":%s,"pid":%s,"command":"%s","agent":"%s","branch":"%s","worktree":"%s","waited_s":%s}' \
          "$m_pos" "$w_prio" "$w_pid" "$(json_esc "${w_cmd:-lease}")" "$(json_esc "$w_agent")" "$(json_esc "$w_branch")" "$(json_esc "$w_wt")" "$w_waited"
      done
    fi
  fi
  printf ']}'

  # Capacity lanes
  printf ',"lanes":{'
  lane_first=1
  for lane in foreground background; do
    [ "$lane_first" -eq 1 ] || printf ','
    lane_first=0
    lane_max="$(hvl_lane_capacity "$lane")"
    lane_in_use=0
    active_items=""
    if [ -n "$hvl_status_scope_dir" ]; then
      budget_dir="$(hvl_lane_budget_dir "$hvl_status_scope_dir" "$lane")"
      for slot_dir in "$budget_dir"/slot-*; do
        [ -f "$slot_dir/owner" ] || continue
        s_rec="$(hvl_owner_read "$slot_dir/owner")"
        s_pid="$(hvl_record_field "$s_rec" pid)"
        if [ -n "$s_pid" ] && hvl_pid_is_live "$s_pid"; then
          lane_in_use=$((lane_in_use + 1))
          s_at="$(hvl_record_field "$s_rec" acquired_at)"
          case "$s_at" in ''|*[!0-9]*) s_at="$now" ;; esac
          s_wt_j="$(hvl_record_field "$s_rec" worktree)"
          s_br_j="$(resolve_branch "$(hvl_record_field "$s_rec" branch)" "$s_wt_j")"
          s_ag_j="$(resolve_agent "$(hvl_record_field "$s_rec" agent)" "$s_wt_j" "$s_br_j")"
          item="$(printf '{"slot":%s,"pid":%s,"command":"%s","agent":"%s","branch":"%s","worktree":"%s","elapsed_s":%s}' \
            "${slot_dir##*/slot-}" "$s_pid" \
            "$(json_esc "$(hvl_record_field "$s_rec" command)")" \
            "$(json_esc "$s_ag_j")" \
            "$(json_esc "$s_br_j")" \
            "$(json_esc "$s_wt_j")" \
            "$((now - s_at))")"
          if [ -n "$active_items" ]; then active_items="$active_items,$item"; else active_items="$item"; fi
        fi
      done
    fi
    printf '"%s":{"in_use":%s,"capacity":%s,"active":[%s],"queued":[' "$lane" "$lane_in_use" "$lane_max" "$active_items"
    if [ -n "$hvl_status_scope_dir" ]; then
      budget_dir="$(hvl_lane_budget_dir "$hvl_status_scope_dir" "$lane")"
      b_rows="$(collect_waiting_sorted "$budget_dir/waiting" "$now" "$lane")"
      if [ -n "$b_rows" ]; then
        b_first=1
        b_pos=0
        printf '%s\n' "$b_rows" | while IFS='	' read -r _t w_prio w_pid w_cmd w_agent w_branch w_wt w_waited; do
          b_pos=$((b_pos + 1))
          [ "$b_first" -eq 1 ] || printf ','
          b_first=0
          printf '{"pos":%s,"priority":%s,"pid":%s,"command":"%s","agent":"%s","branch":"%s","worktree":"%s","waited_s":%s}' \
            "$b_pos" "$w_prio" "$w_pid" "$(json_esc "${w_cmd:-budget}")" "$(json_esc "$w_agent")" "$(json_esc "$w_branch")" "$(json_esc "$w_wt")" "$w_waited"
        done
      fi
    fi
    printf ']}'
  done
  printf '}'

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
