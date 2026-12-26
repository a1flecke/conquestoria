#!/usr/bin/env bash
# Manage SpannerCG (Spanner Code Graph) for Conquestoria against a local
# Spanner Omni container bound strictly to 127.0.0.1.
#
#   ./scripts/spannercg.sh setup            # configure local SpannerCG -> 127.0.0.1:15000
#   ./scripts/spannercg.sh index [args...]  # index this repository into local Spanner Omni
#   ./scripts/spannercg.sh sync [args...]   # incremental sync into local Spanner Omni
#   ./scripts/spannercg.sh census [args...] # run SpannerCG census on this repository
#   ./scripts/spannercg.sh serve            # run SpannerCG MCP server over stdio
#   ./scripts/spannercg.sh status           # fast check: local host + Spanner Omni + config
#   ./scripts/spannercg.sh config           # print MCP client config snippets (never edits user config)
#
# Preferred entrypoint via mise:
#   mise run spannercg:up | spannercg:setup | spannercg:index | spannercg:sync | spannercg:status | spannercg:config
#
# Security:
#   - Connects ONLY to a loopback endpoint (127.0.0.1 / localhost / [::1]) by default.
#   - Never writes or edits ~/.gemini/config/mcp_config.json, ~/.gemini/settings.json, ~/.claude*, or ~/.codex*.
#   - Refuses to run in cloud/CI environments (CI, GITHUB_ACTIONS, CODESPACES,
#     CLOUD_SHELL) so remote agents do not waste tokens or time probing localhost.
#
# Environment overrides:
#   SPANNER_OMNI_PORT      local Spanner Omni gRPC port (default 15000)
#   SPANNERCG_ENDPOINT     override endpoint (default 127.0.0.1:${SPANNER_OMNI_PORT}; must be loopback)
#   SPANNERCG_PACKAGE      npm package to run when spannercg is not installed globally (default @google-cloud/spannercg)
#   SPANNERCG_BIN          explicit path to a pre-installed spannercg binary
#   SPANNERCG_TARGET_DIR   repository directory to index/sync/census (default: active repo root)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PORT="${SPANNER_OMNI_PORT:-15000}"
ENDPOINT="${SPANNERCG_ENDPOINT:-127.0.0.1:${PORT}}"
PACKAGE="${SPANNERCG_PACKAGE:-@google-cloud/spannercg}"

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
    echo "spannercg: cloud/CI environment detected; local SpannerCG is unavailable here." >&2
    exit 1
  fi
}

validate_loopback_endpoint() {
  case "$ENDPOINT" in
    127.0.0.1:*|localhost:*|\[::1\]:*) ;;
    *)
      die "SPANNERCG_ENDPOINT must target loopback (127.0.0.1, localhost, or [::1]), got '$ENDPOINT'"
      ;;
  esac
}

endpoint_port() {
  printf '%s\n' "${ENDPOINT##*:}"
}

grpc_reachable() {
  local target_port
  target_port="$(endpoint_port)"
  case "$target_port" in ''|*[!0-9]*) return 1 ;; esac
  python3 -B -c "
import socket, sys
port = int(sys.argv[1])
try:
    with socket.create_connection(('127.0.0.1', port), timeout=1.0):
        sys.exit(0)
except OSError:
    sys.exit(1)
" "$target_port"
}

run_spannercg() {
  if [ -n "${SPANNERCG_BIN:-}" ]; then
    [ -x "$SPANNERCG_BIN" ] || die "SPANNERCG_BIN is set but is not an executable file"
    "$SPANNERCG_BIN" "$@"
    return $?
  fi
  if command -v spannercg >/dev/null 2>&1; then
    spannercg "$@"
    return $?
  fi
  if [ -n "${MISE_TASK_NAME:-}" ] && command -v npx >/dev/null 2>&1; then
    npx --yes "$PACKAGE" "$@"
    return $?
  fi
  if command -v mise >/dev/null 2>&1; then
    mise -C "$REPO_ROOT" exec -- npx --yes "$PACKAGE" "$@"
    return $?
  fi
  "$SCRIPT_DIR/run-with-mise.sh" npx --yes "$PACKAGE" "$@"
}

require_omni_running() {
  validate_loopback_endpoint
  if ! grpc_reachable; then
    die "local Spanner Omni is not answering at $ENDPOINT. Start it first with: mise run spanner:up"
  fi
}

cmd_setup() {
  guard_local_only
  require_omni_running
  echo "Configuring SpannerCG for local Spanner Omni at $ENDPOINT ..."
  run_spannercg setup --backend omni --endpoint "$ENDPOINT" "$@"
}

cmd_index() {
  guard_local_only
  require_omni_running
  local target_dir="${SPANNERCG_TARGET_DIR:-$REPO_ROOT}"
  cd "$target_dir"
  echo "Indexing Conquestoria ($target_dir) into local Spanner Omni ($ENDPOINT) ..."
  run_spannercg index --store-source "$@"
}

cmd_sync() {
  guard_local_only
  require_omni_running
  local target_dir="${SPANNERCG_TARGET_DIR:-$REPO_ROOT}"
  cd "$target_dir"
  echo "Syncing Conquestoria ($target_dir) into local Spanner Omni ($ENDPOINT) ..."
  run_spannercg sync "$@"
}

cmd_census() {
  guard_local_only
  local target_dir="${SPANNERCG_TARGET_DIR:-$REPO_ROOT}"
  cd "$target_dir"
  run_spannercg census "$@"
}

cmd_serve() {
  guard_local_only
  validate_loopback_endpoint
  exec_serve "$@"
}

exec_serve() {
  if [ -n "${SPANNERCG_BIN:-}" ]; then
    [ -x "$SPANNERCG_BIN" ] || die "SPANNERCG_BIN is set but is not an executable file"
    exec "$SPANNERCG_BIN" serve --mcp "$@"
  fi
  if command -v spannercg >/dev/null 2>&1; then
    exec spannercg serve --mcp "$@"
  fi
  if [ -n "${MISE_TASK_NAME:-}" ] && command -v npx >/dev/null 2>&1; then
    exec npx --yes "$PACKAGE" serve --mcp "$@"
  fi
  if command -v mise >/dev/null 2>&1; then
    exec mise -C "$REPO_ROOT" exec -- npx --yes "$PACKAGE" serve --mcp "$@"
  fi
  exec "$SCRIPT_DIR/run-with-mise.sh" npx --yes "$PACKAGE" serve --mcp "$@"
}

cmd_status() {
  guard_local_only
  validate_loopback_endpoint

  local ready=0
  if [ -f "$REPO_ROOT/spannercg.json" ]; then
    echo "repo config: $REPO_ROOT/spannercg.json (present)"
  else
    echo "repo config: missing spannercg.json"
    ready=1
  fi

  if [ -n "${SPANNERCG_BIN:-}" ] && [ -x "$SPANNERCG_BIN" ]; then
    echo "cli:         $SPANNERCG_BIN"
  elif command -v spannercg >/dev/null 2>&1; then
    echo "cli:         $(command -v spannercg)"
  else
    echo "cli:         via mise/npx ($PACKAGE)"
  fi

  if grpc_reachable; then
    echo "spanner:     $ENDPOINT (answering, loopback only)"
  else
    echo "spanner:     $ENDPOINT (NOT answering — run: mise run spanner:up)"
    ready=1
  fi

  return "$ready"
}

cmd_config() {
  validate_loopback_endpoint
  cat <<EOF
SpannerCG local MCP setup (connects only to loopback $ENDPOINT):

1. Start local Spanner Omni, configure SpannerCG (~/.config/spannercg/), and index Conquestoria:
     mise run spannercg:up
     mise run spannercg:index
   Optional (macOS): auto-sync every 15 min when origin/main advances:
     mise run spannercg:auto-sync:install

2. Connect your local coding agent (run this yourself; agents never edit user MCP configs):

   Claude Code (plugin):
     claude plugin marketplace add cloudspannerecosystem/spannercg
     claude plugin install spannercg@spannercg

   Antigravity (plugin — recommended):
     agy plugin install https://github.com/cloudspannerecosystem/spannercg/plugin

   Antigravity (manual global MCP — merge into ~/.gemini/config/mcp_config.json under "mcpServers"):
     {
       "mcpServers": {
         "spannercg": {
           "command": "npx",
           "args": ["-y", "$PACKAGE", "serve", "--mcp"]
         }
       }
     }

   Gemini CLI (merge into ~/.gemini/settings.json under "mcpServers"):
     {
       "mcpServers": {
         "spannercg": {
           "command": "npx",
           "args": ["-y", "$PACKAGE", "serve", "--mcp"]
         }
       }
     }

   OpenAI Codex (plugin):
     codex plugin marketplace add cloudspannerecosystem/spannercg
     codex plugin add spannercg@spannercg

   OpenAI Codex (direct MCP — writes ~/.codex/config.toml; works without plugin support):
     codex mcp add spannercg -- npx -y $PACKAGE serve --mcp
     codex mcp list

3. Restart or start a new session in each agent so it discovers and registers the
   spannercg_* MCP tools (already-running sessions do not pick up newly added servers).

Note: If a macOS GUI app cannot find 'npx' on its minimal default PATH, point "command"
at the absolute path from 'which npx' (or install globally via 'npm install -g $PACKAGE'
and use 'which spannercg'). Cloud/remote agents do not have access to 127.0.0.1 on this
machine and should skip SpannerCG without probing it.
EOF
}

usage() {
  sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
}

case "${1:-}" in
  setup)               shift; cmd_setup "$@" ;;
  index)               shift; cmd_index "$@" ;;
  sync)                shift; cmd_sync "$@" ;;
  census)              shift; cmd_census "$@" ;;
  serve)               shift; cmd_serve "$@" ;;
  status)              cmd_status ;;
  config|mcp-config)   cmd_config ;;
  -h|--help|help|"")   usage ;;
  *)                   usage >&2; exit 2 ;;
esac
