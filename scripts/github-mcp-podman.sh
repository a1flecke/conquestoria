#!/usr/bin/env bash
# Run GitHub's official MCP server (https://github.com/github/github-mcp-server)
# in a local Podman container, in Streamable HTTP mode, for Gemini CLI to use.
#
#   ./scripts/github-mcp-podman.sh up             # pull (if needed) and start
#   ./scripts/github-mcp-podman.sh down           # stop and remove
#   ./scripts/github-mcp-podman.sh status         # running? reachable?
#   ./scripts/github-mcp-podman.sh logs [-f]      # container logs
#   ./scripts/github-mcp-podman.sh gemini-config  # print the Gemini settings snippet
#
# In HTTP mode the server holds NO token. Each client request carries its own
# `Authorization: Bearer <token>` header, so the container never sees your
# credentials and nothing secret is written by this script. Gemini sends the
# header; see `gemini-config`.
#
# The port is published on 127.0.0.1 only, never on the network.
#
# Environment overrides:
#   GITHUB_MCP_PORT       host port (default 8082)
#   GITHUB_MCP_IMAGE      image (default ghcr.io/github/github-mcp-server:latest)
#   GITHUB_MCP_NAME       container name (default github-mcp-server)
#   GITHUB_MCP_PODMAN     path to the podman executable (default: PATH, then standard install dirs)
#   GITHUB_MCP_TOOLSETS   comma list, e.g. repos,issues,pull_requests (default: upstream defaults)
#   GITHUB_MCP_READ_ONLY  set to 1 to disable all write tools (also reachable at /readonly)

set -euo pipefail

NAME="${GITHUB_MCP_NAME:-github-mcp-server}"
IMAGE="${GITHUB_MCP_IMAGE:-ghcr.io/github/github-mcp-server:latest}"
PORT="${GITHUB_MCP_PORT:-8082}"
CONTAINER_PORT=8082
URL="http://127.0.0.1:${PORT}/"

die() { echo "error: $*" >&2; exit 1; }

# Locate podman. Order: GITHUB_MCP_PODMAN (explicit path), PATH, then the
# standard install directories of the common macOS/Linux installers. Non-login
# shells (agents, cron, IDE terminals) often lack those directories on PATH.
# The chosen binary's directory is prepended to PATH so podman's own helper
# programs (gvproxy, vfkit, ...) resolve next to it.
require_podman() {
  local candidate dir
  if [ -n "${GITHUB_MCP_PODMAN:-}" ]; then
    [ -x "$GITHUB_MCP_PODMAN" ] || die "GITHUB_MCP_PODMAN is set but is not an executable file"
    PATH="$(dirname "$GITHUB_MCP_PODMAN"):$PATH"
  elif ! command -v podman >/dev/null 2>&1; then
    for dir in /opt/podman/bin /opt/homebrew/bin /usr/local/bin /usr/bin; do
      candidate="$dir/podman"
      if [ -x "$candidate" ]; then
        PATH="$dir:$PATH"
        break
      fi
    done
  fi
  command -v podman >/dev/null 2>&1 \
    || die "podman not found. Install it, or set GITHUB_MCP_PODMAN to the podman executable."
}

# On macOS/Windows podman runs containers in a VM. Start it if it is not up.
ensure_machine() {
  if podman info >/dev/null 2>&1; then
    return 0
  fi
  if [ "$(uname -s)" = "Linux" ]; then
    die "podman is installed but 'podman info' fails"
  fi
  if ! podman machine list --format '{{.Name}}' 2>/dev/null | grep -q .; then
    die "no podman machine exists; run: podman machine init"
  fi
  echo "Starting podman machine..."
  podman machine start >/dev/null
  podman info >/dev/null 2>&1 || die "podman machine started but podman is still unreachable"
}

container_exists() { podman container exists "$NAME" 2>/dev/null; }
container_running() {
  [ "$(podman inspect --format '{{.State.Running}}' "$NAME" 2>/dev/null || true)" = "true" ]
}

reachable() {
  # Any HTTP response (even 400/401 for a bare GET) means the server is listening.
  command -v curl >/dev/null 2>&1 || return 0
  curl -s -o /dev/null --max-time 2 "$URL"
}

cmd_up() {
  require_podman
  ensure_machine

  case "$PORT" in ''|*[!0-9]*) die "GITHUB_MCP_PORT must be a number, got '$PORT'" ;; esac

  if container_running; then
    echo "Already running: $NAME on $URL"
    return 0
  fi
  # A stopped or crashed leftover with the same name: remove it so `run` can reuse the name.
  if container_exists; then
    podman rm -f "$NAME" >/dev/null
  fi

  server_args=(http --port "$CONTAINER_PORT")
  if [ -n "${GITHUB_MCP_TOOLSETS:-}" ]; then
    server_args+=(--toolsets "$GITHUB_MCP_TOOLSETS")
  fi
  if [ "${GITHUB_MCP_READ_ONLY:-}" = "1" ]; then
    server_args+=(--read-only)
  fi

  echo "Starting $NAME ($IMAGE) on $URL ..."
  podman run -d --rm \
    --name "$NAME" \
    -p "127.0.0.1:${PORT}:${CONTAINER_PORT}" \
    "$IMAGE" "${server_args[@]}" >/dev/null

  # Wait up to ~15s for the listener.
  for _ in $(seq 1 30); do
    if ! container_running; then
      echo "Container exited during startup. Logs:" >&2
      podman logs "$NAME" 2>&1 | tail -20 >&2 || true
      die "github-mcp-server failed to start"
    fi
    if reachable; then
      echo "Up. MCP endpoint: $URL"
      echo "Gemini config:    $0 gemini-config"
      return 0
    fi
    sleep 0.5
  done
  podman logs "$NAME" 2>&1 | tail -20 >&2 || true
  die "container is running but $URL did not answer within 15s"
}

cmd_down() {
  require_podman
  if ! podman info >/dev/null 2>&1; then
    echo "podman is not reachable (machine stopped); nothing to stop."
    return 0
  fi
  if container_exists; then
    podman rm -f "$NAME" >/dev/null
    echo "Stopped and removed $NAME."
  else
    echo "$NAME is not running."
  fi
}

cmd_status() {
  require_podman
  if ! podman info >/dev/null 2>&1; then
    echo "podman machine: not running"
    exit 1
  fi
  if container_running; then
    echo "container: running ($NAME, image $IMAGE)"
    if reachable; then echo "endpoint:  $URL (answering)"; else echo "endpoint:  $URL (NOT answering)"; fi
  else
    echo "container: not running"
    exit 1
  fi
}

cmd_logs() {
  require_podman
  container_exists || die "$NAME is not running"
  podman logs "$@" "$NAME"
}

cmd_gemini_config() {
  cat <<EOF
Add this to ~/.gemini/settings.json (or <project>/.gemini/settings.json),
merging into any existing "mcpServers" object:

{
  "mcpServers": {
    "github": {
      "httpUrl": "${URL}",
      "headers": {
        "Authorization": "Bearer \$GITHUB_PERSONAL_ACCESS_TOKEN"
      },
      "timeout": 30000
    }
  }
}

Then export a fine-grained GitHub token in the shell that launches gemini:

  export GITHUB_PERSONAL_ACCESS_TOKEN=...   # https://github.com/settings/personal-access-tokens/new

Use "${URL}readonly" as the httpUrl to expose only read tools.
Check it with: gemini mcp list   (or /mcp inside a session)
EOF
}

usage() {
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
}

case "${1:-}" in
  up|start)            cmd_up ;;
  down|stop)           cmd_down ;;
  status)              cmd_status ;;
  logs)                shift; cmd_logs "$@" ;;
  gemini-config|config) cmd_gemini_config ;;
  -h|--help|help|"")   usage ;;
  *)                   usage >&2; exit 2 ;;
esac
