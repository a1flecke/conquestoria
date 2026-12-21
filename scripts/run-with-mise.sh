#!/usr/bin/env sh
set -eu

# Every worktree owns its PnP map because it is generated from that worktree's
# package.json and yarn.lock. Yarn's download cache is shared by Yarn itself;
# sharing a .pnp.cjs map would let a stale branch resolve the wrong dependency
# graph. This adapter always executes from the active worktree.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Git hooks export GIT_DIR, GIT_INDEX_FILE, and related variables. Clear them
# only for repository discovery so a hook's real index remains untouched.
run_without_local_git_env() (
  local_vars="$(git rev-parse --local-env-vars 2>/dev/null || true)"
  for variable in $local_vars; do
    unset "$variable"
  done
  exec "$@"
)

git_without_local_env() {
  run_without_local_git_env git "$@"
}

CURRENT_ROOT="$(git_without_local_env -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || echo "$SCRIPT_DIR")"

# Vite/Vitest caches are writable state and always belong to the active
# worktree. Vitest config consumes this override.
export CONQUESTORIA_VITEST_CACHE_DIR="$CURRENT_ROOT/.vite/vitest"

case "${1:-},${2:-}" in
  yarn,setup:hooks)
    run_without_local_git_env sh "$CURRENT_ROOT/scripts/setup-git-hooks.sh"
    exit $?
    ;;
  yarn,install)
    cd "$CURRENT_ROOT"
    shift
    run_without_local_git_env mise exec -- yarn "$@"
    exit $?
    ;;
esac

if [ "${1:-}" = 'yarn' ] && { [ ! -f "$CURRENT_ROOT/.pnp.cjs" ] || [ -L "$CURRENT_ROOT/.pnp.cjs" ]; }; then
  echo "ERROR: dependencies are not installed in this worktree: $CURRENT_ROOT" >&2
  echo "Run: $CURRENT_ROOT/scripts/run-with-mise.sh yarn install --immutable" >&2
  exit 1
fi

cd "$CURRENT_ROOT"
# Admit the actual work, never a durable launcher or a caller holding a queue position.
# Suite and build entry points also cover Yarn calls made inside verify:pr.
if [ -z "${CI:-}${VERIFICATION_PARENT_TICKET:-}" ]; then
  kind=""
  default_caller=""
  case "${1:-},${2:-}" in
    node,*edit-check.mjs) kind=edit; default_caller=edit-check ;;
    yarn,vitest|yarn,test:watch) kind=focused; default_caller=vitest ;;
    yarn,tsc) kind=types; default_caller=typecheck ;;
    yarn,test:hooks) kind=hooks; default_caller=hooks ;;
    yarn,playwright|node,*capture-issue-*.mjs|node,*startup-payload/*.cjs) kind=browser; default_caller=playwright ;;
    node,*run-with-timeout.mjs)
      case "${4:-}" in
        ai-playability) kind=focused; default_caller=ai-playability ;;
        ai-long-horizon) kind=long; default_caller=ai-long ;;
        perf-report) kind=long; default_caller=perf-report ;;
      esac ;;
  esac
  if [ -n "$kind" ]; then
    if [ -z "${VERIFICATION_CALLER:-}" ] && [ -n "$default_caller" ]; then
      export VERIFICATION_CALLER="$default_caller"
    fi
    run_without_local_git_env python3 -B scripts/verification-supervisor.py "$kind" mise exec -- "$@"
    exit $?
  fi
fi
run_without_local_git_env mise exec -- "$@"
