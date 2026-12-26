#!/usr/bin/env bash
# Run Google Spanner Omni (free local single-server Spanner) in a local Podman
# container, bound strictly to 127.0.0.1 (loopback only — never exposed on LAN).
#
#   ./scripts/spanner-omni.sh up             # pull (if needed) and start
#   ./scripts/spanner-omni.sh down           # stop and remove container (keeps volume)
#   ./scripts/spanner-omni.sh status         # running? reachable on 127.0.0.1?
#   ./scripts/spanner-omni.sh logs [-f]      # container logs
#   ./scripts/spanner-omni.sh sql [args...]  # run Spanner CLI inside container
#
# Preferred entrypoint via mise:
#   mise run spanner:up | spanner:down | spanner:status | spanner:logs
#
# Security:
#   - Ports are published ONLY on 127.0.0.1 (never 0.0.0.0, never --network host).
#   - Only a named persistent volume (SPANNER_OMNI_VOLUME -> /spanner) is mounted;
#     never mounts /, $HOME, or a container socket.
#   - Refuses to run in cloud/CI environments (CI, GITHUB_ACTIONS, CODESPACES,
#     CLOUD_SHELL) unless SPANNER_OMNI_ALLOW_REMOTE=1 is explicitly set.
#
# Environment overrides:
#   SPANNER_OMNI_PORT          host gRPC port on 127.0.0.1 (default 15000)
#   SPANNER_OMNI_CONSOLE_PORT  host console port on 127.0.0.1 (default 15026)
#   SPANNER_OMNI_IMAGE         image (default us-docker.pkg.dev/spanner-omni/images/spanner-omni:2026.r6.3)
#   SPANNER_OMNI_NAME          container name (default spanner-omni)
#   SPANNER_OMNI_VOLUME        persistent volume name (default spanner-omni-data)
#   SPANNER_OMNI_PODMAN        path to the podman executable (default: PATH, then standard install dirs)
#   SPANNER_OMNI_WAIT_SECONDS  startup readiness timeout in seconds (default 60)

set -euo pipefail

NAME="${SPANNER_OMNI_NAME:-spanner-omni}"
IMAGE="${SPANNER_OMNI_IMAGE:-us-docker.pkg.dev/spanner-omni/images/spanner-omni:2026.r6.3}"
PORT="${SPANNER_OMNI_PORT:-15000}"
CONSOLE_PORT="${SPANNER_OMNI_CONSOLE_PORT:-15026}"
VOLUME="${SPANNER_OMNI_VOLUME:-spanner-omni-data}"
WAIT_SECONDS="${SPANNER_OMNI_WAIT_SECONDS:-60}"
CONTAINER_GRPC_PORT=15000
CONTAINER_CONSOLE_PORT=15026
ENDPOINT="127.0.0.1:${PORT}"
CONSOLE_URL="http://127.0.0.1:${CONSOLE_PORT}/"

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
    echo "spanner-omni: cloud/CI environment detected; local Spanner Omni is unavailable here." >&2
    exit 1
  fi
}

validate_port() {
  local label="$1"
  local value="$2"
  case "$value" in ''|*[!0-9]*) die "$label must be a port number, got '$value'" ;; esac
  if [ "$value" -lt 1 ] || [ "$value" -gt 65535 ]; then
    die "$label must be between 1 and 65535, got '$value'"
  fi
}

# Locate podman. Order: SPANNER_OMNI_PODMAN (explicit path), PATH, then the
# standard install directories of the common macOS/Linux installers.
require_podman() {
  local candidate dir
  if [ -n "${SPANNER_OMNI_PODMAN:-}" ]; then
    [ -x "$SPANNER_OMNI_PODMAN" ] || die "SPANNER_OMNI_PODMAN is set but is not an executable file"
    PATH="$(dirname "$SPANNER_OMNI_PODMAN"):$PATH"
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
    || die "podman not found. Install it, or set SPANNER_OMNI_PODMAN to the podman executable."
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

ensure_volume() {
  if ! podman volume exists "$VOLUME" 2>/dev/null; then
    podman volume create "$VOLUME" >/dev/null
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

spanner_ready() {
  podman exec "$NAME" /google/spanner/bin/spanner databases list >/dev/null 2>&1 && grpc_reachable
}

cmd_up() {
  guard_local_only
  require_podman
  ensure_machine

  validate_port "SPANNER_OMNI_PORT" "$PORT"
  validate_port "SPANNER_OMNI_CONSOLE_PORT" "$CONSOLE_PORT"
  case "$WAIT_SECONDS" in ''|*[!0-9]*) die "SPANNER_OMNI_WAIT_SECONDS must be a number, got '$WAIT_SECONDS'" ;; esac

  if container_running; then
    echo "Already running: $NAME on $ENDPOINT (console: $CONSOLE_URL)"
    return 0
  fi

  # A stopped or crashed leftover with the same name: remove it so `run` can reuse the name.
  # The named volume ($VOLUME) is preserved across restarts.
  if container_exists; then
    podman rm -f "$NAME" >/dev/null
  fi

  ensure_volume

  local volume_mount="${VOLUME}:/spanner"
  if [ "$(uname -s)" = "Linux" ]; then
    volume_mount="${VOLUME}:/spanner:z"
  fi

  echo "Starting $NAME ($IMAGE) on $ENDPOINT (loopback only) ..."
  # Listen on all interfaces *inside* the container's isolated network namespace so
  # Podman's host-side port forwarder (-p 127.0.0.1:...) can reach it. On the host,
  # ports are bound strictly to 127.0.0.1 (never exposed to the LAN).
  podman run -d \
    --name "$NAME" \
    -v "$volume_mount" \
    -p "127.0.0.1:${PORT}:${CONTAINER_GRPC_PORT}" \
    -p "127.0.0.1:${CONSOLE_PORT}:${CONTAINER_CONSOLE_PORT}" \
    "$IMAGE" \
    start-single-server --listen-addresses 0.0.0.0 >/dev/null

  local attempts=$((WAIT_SECONDS * 2))
  local i=0
  while [ "$i" -lt "$attempts" ]; do
    if ! container_running; then
      echo "Container exited during startup. Logs:" >&2
      podman logs "$NAME" 2>&1 | tail -30 >&2 || true
      die "spanner-omni failed to start"
    fi
    if spanner_ready; then
      echo "Up. gRPC endpoint: $ENDPOINT (127.0.0.1 only)"
      echo "Console URL:       $CONSOLE_URL (127.0.0.1 only)"
      echo "Volume:            $VOLUME"
      echo "Next step:         mise run spannercg:setup"
      return 0
    fi
    sleep 0.5
    i=$((i + 1))
  done

  podman logs "$NAME" 2>&1 | tail -30 >&2 || true
  die "container is running but $ENDPOINT did not answer within ${WAIT_SECONDS}s"
}

cmd_down() {
  guard_local_only
  require_podman
  if ! podman info >/dev/null 2>&1; then
    echo "podman is not reachable (machine stopped); nothing to stop."
    return 0
  fi
  if container_exists; then
    podman rm -f "$NAME" >/dev/null
    echo "Stopped and removed $NAME (persistent volume '$VOLUME' preserved)."
  else
    echo "$NAME is not running."
  fi
}

cmd_status() {
  guard_local_only
  require_podman
  validate_port "SPANNER_OMNI_PORT" "$PORT"
  if ! podman info >/dev/null 2>&1; then
    echo "podman machine: not running"
    exit 1
  fi
  if container_running; then
    echo "container: running ($NAME, image $IMAGE)"
    echo "volume:    $VOLUME"
    if spanner_ready; then
      echo "endpoint:  $ENDPOINT (answering, loopback only)"
    else
      echo "endpoint:  $ENDPOINT (NOT ready)"
      exit 1
    fi
  else
    echo "container: not running ($NAME)"
    exit 1
  fi
}

cmd_logs() {
  guard_local_only
  require_podman
  container_exists || die "$NAME is not running"
  podman logs "$@" "$NAME"
}

cmd_sql() {
  guard_local_only
  require_podman
  container_running || die "$NAME is not running; start it with: mise run spanner:up"
  podman exec -it "$NAME" /google/spanner/bin/spanner "$@"
}

usage() {
  sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
}

case "${1:-}" in
  up|start)           cmd_up ;;
  down|stop)          cmd_down ;;
  status)             cmd_status ;;
  logs)               shift; cmd_logs "$@" ;;
  sql|cli)            shift; cmd_sql "$@" ;;
  -h|--help|help|"")  usage ;;
  *)                  usage >&2; exit 2 ;;
esac
