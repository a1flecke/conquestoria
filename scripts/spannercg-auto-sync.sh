#!/usr/bin/env bash
# Background auto-sync for local SpannerCG when origin/main advances.
#
#   ./scripts/spannercg-auto-sync.sh run        # fetch origin/main; sync only if SHA changed & Spanner Omni is up
#   ./scripts/spannercg-auto-sync.sh install    # install & load macOS launchd agent (every 15 min)
#   ./scripts/spannercg-auto-sync.sh uninstall  # unload & remove macOS launchd agent
#   ./scripts/spannercg-auto-sync.sh status     # show launchd status, last synced SHA, and log path
#   ./scripts/spannercg-auto-sync.sh logs       # show recent auto-sync log lines
#
# Preferred entrypoint via mise:
#   mise run spannercg:auto-sync:install | uninstall | status | run | logs
#
# How it stays safe and fast:
#   - Uses a dedicated standalone clone under ${XDG_CACHE_HOME:-$HOME/.cache}/conquestoria/spannercg-sync/repo
#     so it never touches your main checkout, active worktrees, or .git/ locks.
#   - Exits immediately if running in CI/cloud or if local Spanner Omni (127.0.0.1:15000) is not running.
#   - Exits immediately (no SpannerCG work) if origin/main SHA matches the last synced SHA.
#   - Uses a non-blocking lock directory so overlapping runs never collide.
#
# Environment overrides:
#   SPANNERCG_SYNC_DIR       state + clean clone directory (default ${XDG_CACHE_HOME:-$HOME/.cache}/conquestoria/spannercg-sync)
#   SPANNERCG_SYNC_INTERVAL  launchd StartInterval in seconds (default 900)
#   SPANNERCG_SYNC_PLIST     launchd plist path (default $HOME/Library/LaunchAgents/dev.conquestoria.spannercg-sync.plist)
#   SPANNERCG_SYNC_BRANCH    remote branch to track (default main)
#   SPANNER_OMNI_PORT        local Spanner Omni gRPC port on 127.0.0.1 (default 15000)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
STATE_DIR="${SPANNERCG_SYNC_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/conquestoria/spannercg-sync}"
SYNC_REPO="$STATE_DIR/repo"
LAST_SHA_FILE="$STATE_DIR/last-synced-sha"
LOG_FILE="$STATE_DIR/sync.log"
LOCK_DIR="$STATE_DIR/lock"
INTERVAL="${SPANNERCG_SYNC_INTERVAL:-900}"
BRANCH="${SPANNERCG_SYNC_BRANCH:-main}"
PORT="${SPANNER_OMNI_PORT:-15000}"
LABEL="dev.conquestoria.spannercg-sync"
PLIST="${SPANNERCG_SYNC_PLIST:-$HOME/Library/LaunchAgents/${LABEL}.plist}"

die() { echo "error: $*" >&2; exit 1; }

is_remote_or_ci() {
  [ "${SPANNER_OMNI_ALLOW_REMOTE:-0}" = "1" ] && return 1
  [ "${CI:-}" = "true" ] || [ "${CI:-}" = "1" ] \
    || [ "${GITHUB_ACTIONS:-}" = "true" ] \
    || [ "${CODESPACES:-}" = "true" ] \
    || [ "${CLOUD_SHELL:-}" = "true" ]
}

guard_local_only() {
  if is_remote_or_ci; then
    echo "spannercg-auto-sync: cloud/CI environment detected; local auto-sync is unavailable here." >&2
    exit 1
  fi
}

grpc_reachable() {
  python3 -B -c "
import socket, sys
port = int(sys.argv[1])
try:
    with socket.create_connection(('127.0.0.1', port), timeout=1.0):
        sys.exit(0)
except OSError:
    sys.exit(1)
" "$PORT"
}

acquire_lock() {
  mkdir -p "$STATE_DIR"
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid"
    trap 'rm -rf "$LOCK_DIR"' EXIT
    return 0
  fi
  local holder_pid=""
  [ -f "$LOCK_DIR/pid" ] && holder_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  if [ -n "$holder_pid" ] && kill -0 "$holder_pid" 2>/dev/null; then
    echo "spannercg-auto-sync: another sync is already running (pid $holder_pid); skipping."
    return 1
  fi
  # Stale lock from a crashed run
  rm -rf "$LOCK_DIR"
  mkdir "$LOCK_DIR" 2>/dev/null || return 1
  printf '%s\n' "$$" > "$LOCK_DIR/pid"
  trap 'rm -rf "$LOCK_DIR"' EXIT
  return 0
}

ensure_sync_repo() {
  local remote_url ref_repo git_common
  remote_url="${SPANNERCG_SYNC_REMOTE_URL:-$(git -C "$REPO_ROOT" remote get-url origin 2>/dev/null || true)}"
  [ -n "$remote_url" ] || die "cannot determine git remote 'origin' URL from $REPO_ROOT"

  git_common="$(git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  ref_repo=""
  if [ -n "$git_common" ] && [ -d "$git_common" ]; then
    ref_repo="$(dirname "$git_common")"
  fi

  if [ ! -d "$SYNC_REPO/.git" ]; then
    rm -rf "$SYNC_REPO"
    if [ -n "$ref_repo" ] && [ -d "$ref_repo/.git" ]; then
      git clone --no-checkout --quiet --reference-if-able "$ref_repo" "$remote_url" "$SYNC_REPO"
    else
      git clone --no-checkout --quiet "$remote_url" "$SYNC_REPO"
    fi
  else
    git -C "$SYNC_REPO" remote set-url origin "$remote_url"
  fi
}

cmd_run() {
  guard_local_only
  if ! grpc_reachable; then
    echo "spannercg-auto-sync: local Spanner Omni (127.0.0.1:${PORT}) is not running; skipping."
    return 0
  fi

  acquire_lock || return 0
  ensure_sync_repo

  git -C "$SYNC_REPO" fetch --quiet origin "$BRANCH"
  local target_sha last_sha=""
  target_sha="$(git -C "$SYNC_REPO" rev-parse FETCH_HEAD)"
  [ -f "$LAST_SHA_FILE" ] && last_sha="$(cat "$LAST_SHA_FILE" 2>/dev/null || true)"

  if [ "$target_sha" = "$last_sha" ] && [ "${SPANNERCG_SYNC_FORCE:-0}" != "1" ]; then
    echo "spannercg-auto-sync: already synced at ${target_sha:0:9} (origin/${BRANCH})."
    return 0
  fi

  git -C "$SYNC_REPO" checkout --force --detach --quiet FETCH_HEAD

  if [ ! -f "$SYNC_REPO/spannercg.json" ]; then
    echo "spannercg-auto-sync: origin/${BRANCH} (${target_sha:0:9}) has no spannercg.json yet; skipping."
    return 0
  fi

  echo "spannercg-auto-sync: syncing origin/${BRANCH} (${last_sha:-none} -> ${target_sha:0:9}) ..."
  if ! SPANNERCG_TARGET_DIR="$SYNC_REPO" "$SCRIPT_DIR/spannercg.sh" sync --no-local-state --store-source; then
    echo "spannercg-auto-sync: sync did not succeed (repo may not be indexed yet); trying initial index ..."
    SPANNERCG_TARGET_DIR="$SYNC_REPO" "$SCRIPT_DIR/spannercg.sh" index --no-local-state
  fi

  printf '%s\n' "$target_sha" > "$LAST_SHA_FILE"
  echo "spannercg-auto-sync: synced ${target_sha:0:9}."
}

resolve_mise_bin_dir() {
  local mise_bin
  mise_bin="$(command -v mise 2>/dev/null || true)"
  if [ -n "$mise_bin" ]; then
    dirname "$mise_bin"
  else
    printf '%s\n' "$HOME/.local/bin"
  fi
}

write_plist() {
  case "$INTERVAL" in ''|*[!0-9]*) die "SPANNERCG_SYNC_INTERVAL must be a positive integer, got '$INTERVAL'" ;; esac
  [ "$INTERVAL" -ge 60 ] || die "SPANNERCG_SYNC_INTERVAL must be at least 60 seconds, got '$INTERVAL'"

  local mise_dir path_env script_path git_common main_root
  mise_dir="$(resolve_mise_bin_dir)"
  path_env="${mise_dir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
  script_path="${SCRIPT_DIR}/spannercg-auto-sync.sh"
  git_common="$(git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  if [ -n "$git_common" ] && [ -d "$git_common" ]; then
    main_root="$(dirname "$git_common")"
    if [ -x "${main_root}/scripts/spannercg-auto-sync.sh" ]; then
      script_path="${main_root}/scripts/spannercg-auto-sync.sh"
    fi
  fi

  mkdir -p "$(dirname "$PLIST")" "$STATE_DIR"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${script_path}</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${path_env}</string>
    <key>SPANNER_OMNI_PORT</key>
    <string>${PORT}</string>
    <key>SPANNERCG_SYNC_DIR</key>
    <string>${STATE_DIR}</string>
    <key>SPANNERCG_SYNC_BRANCH</key>
    <string>${BRANCH}</string>
  </dict>
  <key>StartInterval</key>
  <integer>${INTERVAL}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
</dict>
</plist>
EOF
}

cmd_install() {
  guard_local_only
  [ "$(uname -s)" = "Darwin" ] || die "launchd install is macOS-only; on Linux schedule 'mise run spannercg:auto-sync:run' via cron or systemd user timer"

  write_plist
  local domain="gui/$(id -u)"
  launchctl bootout "$domain" "$PLIST" >/dev/null 2>&1 || true
  launchctl bootstrap "$domain" "$PLIST"
  echo "Installed and started launchd agent: $LABEL"
  echo "  plist:    $PLIST"
  echo "  interval: every ${INTERVAL}s (tracks origin/${BRANCH})"
  echo "  log:      $LOG_FILE"
  echo "  remove:   mise run spannercg:auto-sync:uninstall"
}

cmd_uninstall() {
  guard_local_only
  if [ "$(uname -s)" = "Darwin" ] && [ -f "$PLIST" ]; then
    local domain="gui/$(id -u)"
    launchctl bootout "$domain" "$PLIST" >/dev/null 2>&1 || true
    rm -f "$PLIST"
    echo "Unloaded and removed launchd agent: $LABEL ($PLIST)"
  else
    echo "No launchd agent plist found at $PLIST."
  fi
}

cmd_status() {
  guard_local_only
  if [ "$(uname -s)" = "Darwin" ]; then
    if launchctl print "gui/$(id -u)/${LABEL}" >/dev/null 2>&1; then
      echo "launchd:     loaded ($LABEL, plist $PLIST)"
    elif [ -f "$PLIST" ]; then
      echo "launchd:     plist present but not loaded ($PLIST)"
    else
      echo "launchd:     not installed (run: mise run spannercg:auto-sync:install)"
    fi
  fi

  if [ -f "$LAST_SHA_FILE" ]; then
    echo "last synced: $(cat "$LAST_SHA_FILE") (origin/${BRANCH})"
  else
    echo "last synced: never"
  fi

  if grpc_reachable; then
    echo "spanner:     127.0.0.1:${PORT} (answering, loopback only)"
  else
    echo "spanner:     127.0.0.1:${PORT} (not running)"
  fi

  echo "sync repo:   $SYNC_REPO"
  echo "log:         $LOG_FILE"
}

cmd_logs() {
  guard_local_only
  if [ -f "$LOG_FILE" ]; then
    tail -n "${1:-50}" "$LOG_FILE"
  else
    echo "No log file yet at $LOG_FILE."
  fi
}

usage() {
  sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
}

case "${1:-}" in
  run)                cmd_run ;;
  install)            cmd_install ;;
  uninstall|remove)   cmd_uninstall ;;
  status)             cmd_status ;;
  logs)               shift; cmd_logs "$@" ;;
  write-plist)        write_plist ;;
  -h|--help|help|"")  usage ;;
  *)                  usage >&2; exit 2 ;;
esac
