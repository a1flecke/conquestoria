#!/bin/sh
# Tailscale-friendly background manager for the Conquestoria local verification dashboard (#2166).
#
#   scripts/verify-local-dashboard.sh start    start (or reuse) the detached dashboard on 0.0.0.0:4783
#   scripts/verify-local-dashboard.sh stop     stop the recorded dashboard process (never pkill/killall)
#   scripts/verify-local-dashboard.sh status   show running/stopped status, PID, and Local/Tailscale URLs
#
# Shared host safety: acts ONLY on the recorded PID in the host-scoped state directory, and only
# after verifying the live command line matches verify-local-dashboard.py (guards PID reuse).

set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=scripts/host-verification-lease.sh
. "$SCRIPT_DIR/host-verification-lease.sh"

HOST="${VERIFY_DASHBOARD_HOST:-0.0.0.0}"
PORT="${VERIFY_DASHBOARD_PORT:-4783}"
DASHBOARD_PY="$SCRIPT_DIR/verify-local-dashboard.py"

die() { echo "verify-local-dashboard: $*" >&2; exit 2; }

usage() {
  cat >&2 <<'USAGE'
usage: scripts/verify-local-dashboard.sh start|stop|status

  start    start (or reuse) the verification dashboard in the background on 0.0.0.0:4783
  stop     stop the recorded verification dashboard process (safe to repeat)
  status   show running/stopped status, PID, and Local/Tailscale URLs
USAGE
  exit 2
}

state_dir() {
  if [ -n "${VERIFY_DASHBOARD_STATE_DIR:-}" ]; then
    printf '%s\n' "$VERIFY_DASHBOARD_STATE_DIR"
  else
    printf '%s/dashboard\n' "$(hvl_resolve_host_scope_dir)"
  fi
}

rec_get() { sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1; }

dashboard_pid_is_ours() {
  pid="$1"
  hvl_job_pid_is_live "$pid" || return 1
  ps -o command= -p "$pid" 2>/dev/null | grep -q 'verify-local-dashboard\.py'
}

detect_tailscale_host() {
  python3 -B -c "
import sys
sys.path.insert(0, sys.argv[1])
import importlib.util
spec = importlib.util.spec_from_file_location('vld', sys.argv[2])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
host = mod.detect_tailscale_host()
if host:
    print(host)
" "$SCRIPT_DIR" "$DASHBOARD_PY" 2>/dev/null || true
}

print_urls() {
  rec_host="$1"
  rec_port="$2"
  ts_host="$3"
  if [ "$rec_host" = "0.0.0.0" ] || [ "$rec_host" = "::" ]; then
    echo "  local:     http://127.0.0.1:${rec_port}"
    if [ -n "$ts_host" ]; then
      echo "  tailscale: http://${ts_host}:${rec_port}"
    else
      echo "  tailscale: (not detected; reachable on any host interface on port ${rec_port})"
    fi
  else
    echo "  url:       http://${rec_host}:${rec_port}"
  fi
}

wait_for_port() {
  target_port="$1"
  target_pid="$2"
  python3 -B -c "
import os, socket, sys, time
port = int(sys.argv[1])
pid = int(sys.argv[2])
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    try:
        os.kill(pid, 0)
    except OSError:
        sys.exit(1)
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=0.2):
            sys.exit(0)
    except OSError:
        time.sleep(0.05)
sys.exit(1)
" "$target_port" "$target_pid"
}

cmd_start() {
  sdir="$(state_dir)"
  mkdir -p "$sdir"
  rec="$sdir/record"
  log="$sdir/dashboard.log"

  if [ -f "$rec" ]; then
    existing_pid="$(rec_get "$rec" pid)"
    existing_port="$(rec_get "$rec" port)"
    existing_host="$(rec_get "$rec" host)"
    if [ -n "$existing_pid" ] && dashboard_pid_is_ours "$existing_pid"; then
      ts_host="$(detect_tailscale_host)"
      echo "Verification dashboard already running (pid ${existing_pid})."
      print_urls "${existing_host:-$HOST}" "${existing_port:-$PORT}" "$ts_host"
      echo "  log:       ${log}"
      echo "  stop:      mise run verify:ui:stop"
      return 0
    fi
    rm -f "$rec"
  fi

  pid="$(python3 -B -c "
import subprocess, sys
script, host, port, log_path = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
with open(log_path, 'ab') as log_fp:
    proc = subprocess.Popen(
        [sys.executable, '-B', script, '--host', host, '--port', port],
        stdin=subprocess.DEVNULL,
        stdout=log_fp,
        stderr=subprocess.STDOUT,
        start_new_session=True,
        close_fds=True,
    )
print(proc.pid)
" "$DASHBOARD_PY" "$HOST" "$PORT" "$log")"

  if ! wait_for_port "$PORT" "$pid"; then
    echo "verify-local-dashboard: failed to start on ${HOST}:${PORT} (see ${log})" >&2
    tail -n 20 "$log" >&2 || true
    exit 1
  fi

  ts_host="$(detect_tailscale_host)"
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  tmp_rec="$sdir/record.tmp.$$"
  {
    printf 'pid=%s\n' "$pid"
    printf 'host=%s\n' "$HOST"
    printf 'port=%s\n' "$PORT"
    printf 'tailscale_host=%s\n' "$ts_host"
    printf 'started_at=%s\n' "$now"
  } > "$tmp_rec"
  mv "$tmp_rec" "$rec"

  echo "Verification dashboard started (pid ${pid})."
  print_urls "$HOST" "$PORT" "$ts_host"
  echo "  log:       ${log}"
  echo "  stop:      mise run verify:ui:stop"
}

cmd_stop() {
  sdir="$(state_dir)"
  rec="$sdir/record"

  if [ ! -f "$rec" ]; then
    echo "Verification dashboard is not running."
    return 0
  fi

  pid="$(rec_get "$rec" pid)"
  if [ -z "$pid" ] || ! dashboard_pid_is_ours "$pid"; then
    rm -f "$rec"
    echo "Verification dashboard is not running (cleared stale record)."
    return 0
  fi

  kill -TERM "$pid" 2>/dev/null || true
  waited=0
  while hvl_job_pid_is_live "$pid" && [ "$waited" -lt 50 ]; do
    sleep 0.1
    waited=$((waited + 1))
  done

  if dashboard_pid_is_ours "$pid"; then
    kill -KILL "$pid" 2>/dev/null || true
    sleep 0.1
  fi

  rm -f "$rec"
  echo "Stopped verification dashboard (pid ${pid})."
}

cmd_status() {
  sdir="$(state_dir)"
  rec="$sdir/record"
  log="$sdir/dashboard.log"

  if [ ! -f "$rec" ]; then
    echo "Verification dashboard: stopped"
    echo "  start:     mise run verify:ui:start"
    return 0
  fi

  pid="$(rec_get "$rec" pid)"
  rec_host="$(rec_get "$rec" host)"
  rec_port="$(rec_get "$rec" port)"
  started_at="$(rec_get "$rec" started_at)"

  if [ -z "$pid" ] || ! dashboard_pid_is_ours "$pid"; then
    echo "Verification dashboard: stopped (stale record for pid ${pid:-unknown})"
    echo "  start:     mise run verify:ui:start"
    return 0
  fi

  ts_host="$(detect_tailscale_host)"
  echo "Verification dashboard: running (pid ${pid}, started ${started_at:-unknown})"
  print_urls "${rec_host:-$HOST}" "${rec_port:-$PORT}" "$ts_host"
  echo "  log:       ${log}"
  echo "  stop:      mise run verify:ui:stop"
}

[ "$#" -eq 1 ] || usage
case "$1" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  *) usage ;;
esac
