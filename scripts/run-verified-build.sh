#!/bin/sh
# Wrapper for `yarn build` / `yarn build:tauri`:
#   1. Publishes a lightweight active-build marker in the shared host scope dir
#      so `yarn verify:local:status` surfaces concurrent builds without blocking
#      builds behind long-running Vitest slots.
#   2. For standard web builds (`--web`, default), records a clean-HEAD
#      capability proof in `.verification/build.status` (`proof_format=1`,
#      `capabilities=build`) ONLY when the worktree is clean before AND after
#      the build, `HEAD` did not move, and the build exited 0.

set -eu

mode=web
if [ "${1:-}" = '--tauri' ]; then
  mode=tauri
  shift
fi

script_dir="$(cd "$(dirname "$0")" && pwd)"
if [ -z "${CI:-}${VERIFICATION_PARENT_TICKET:-}" ] && [ -f "$script_dir/verification-supervisor.py" ]; then
  if [ "$mode" = tauri ]; then set -- --tauri "$@"; fi
  exec python3 -B "$script_dir/verification-supervisor.py" build sh "$0" "$@"
fi
repo_root="$(git -C "$script_dir" rev-parse --show-toplevel)"
# shellcheck source=./host-verification-lease.sh
. "$repo_root/scripts/host-verification-lease.sh"

activity_file=""
cleanup_activity() {
  [ -z "$activity_file" ] || rm -f "$activity_file"
}
trap cleanup_activity EXIT
trap 'cleanup_activity; exit 130' INT
trap 'cleanup_activity; exit 143' TERM

if [ -z "${CI:-}" ] && [ -z "${HOST_VERIFICATION_LEASE_DISABLE:-}" ]; then
  host_scope_dir="$(hvl_resolve_host_scope_dir 2>/dev/null || true)"
  if [ -n "$host_scope_dir" ]; then
    activity_dir="$host_scope_dir/activity"
    if mkdir -p "$activity_dir" 2>/dev/null; then
      b_branch="$(hvl_detect_branch "$repo_root")"
      b_agent="$(hvl_detect_agent "$repo_root" "$b_branch")"
      activity_file="$activity_dir/build-$$"
      printf 'pid=%s\ncommand=%s\nagent=%s\nbranch=%s\nworktree=%s\nstarted_at=%s\n' \
        "$$" "build:$mode" "$b_agent" "$b_branch" "$repo_root" "$(hvl_now)" > "$activity_file" 2>/dev/null || activity_file=""
    fi
  fi
fi

artifact_dir="${VERIFY_PR_ARTIFACT_DIR:-$repo_root/.verification}"
build_status="$artifact_dir/build.status"
initially_clean=0
head_sha=""
if [ "$mode" = web ]; then
  head_sha="$(git -C "$repo_root" rev-parse HEAD 2>/dev/null || true)"
  if [ -n "$head_sha" ] && [ -z "$(git -C "$repo_root" status --porcelain=v1 --untracked-files=all 2>/dev/null)" ]; then
    initially_clean=1
  fi
fi

set +e
if [ "$mode" = tauri ]; then
  tsc && vite build --mode tauri && node scripts/assert-no-e2e-runtime.mjs dist
  build_exit=$?
else
  tsc && vite build && node scripts/version-sw-cache.mjs && node scripts/assert-no-e2e-runtime.mjs dist
  build_exit=$?
fi
set -e

if [ "$mode" = web ]; then
  if [ "$build_exit" -eq 0 ] \
    && [ "$initially_clean" -eq 1 ] \
    && [ -n "$head_sha" ] \
    && [ "$(git -C "$repo_root" rev-parse HEAD 2>/dev/null || true)" = "$head_sha" ] \
    && [ -z "$(git -C "$repo_root" status --porcelain=v1 --untracked-files=all 2>/dev/null)" ]; then
    mkdir -p "$artifact_dir"
    tmp_status="$build_status.tmp.$$"
    {
      printf 'proof_format=1\n'
      printf 'worktree=%s\n' "$repo_root"
      printf 'head=%s\n' "$head_sha"
      printf 'exit_code=0\n'
      printf 'capabilities=build\n'
      printf 'completed_at=%s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || true)"
    } > "$tmp_status"
    mv "$tmp_status" "$build_status"
  else
    rm -f "$build_status"
  fi
fi

exit "$build_exit"
