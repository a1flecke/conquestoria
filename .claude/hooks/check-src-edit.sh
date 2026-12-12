#!/usr/bin/env bash
# Claude Code PostToolUse hook — inspects the most recent Write/Edit target
# and returns exit 2 with stderr feedback for source lint findings.
#
# This script is fired by settings.json after every Write/Edit under src/.
# Exit 2 means "non-blocking error"; the tool already ran, stderr goes back
# to Claude as feedback for its next turn.

set -u

payload="$(cat)"
file_path="$(printf '%s' "$payload" | jq -r '.tool_input.file_path // empty')"
case "$file_path" in
  '') exit 0 ;;
  /*) ;;
  *)
    event_root="$(printf '%s' "$payload" | jq -r '.cwd // empty')"
    [ -n "$event_root" ] || exit 0
    file_path="$event_root/$file_path"
    ;;
esac

# Only police TypeScript source under src/
case "$file_path" in
  */src/*.ts|*/src/**/*.ts|*/src/*.tsx|*/src/**/*.tsx) : ;;
  *) exit 0 ;;
esac

[ -f "$file_path" ] || exit 0

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

target_root="$(git -C "$(dirname "$file_path")" rev-parse --show-toplevel 2>/dev/null)" || exit 0
hook_common="$(git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || {
  printf 'check-src-edit: cannot locate the hook repository\n' >&2
  exit 2
}
target_common="$(git -C "$target_root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || {
  printf 'check-src-edit: cannot locate the repository for %s\n' "$file_path" >&2
  exit 2
}
[ "$hook_common" = "$target_common" ] || exit 0

target_dir="$(cd "$(dirname "$file_path")" && pwd -P)" || exit 2
file_path="$target_dir/$(basename "$file_path")"
case "$file_path" in
  "$target_root"/src/*.ts|"$target_root"/src/*.tsx) ;;
  *) exit 0 ;;
esac

if ! output="$("$target_root/scripts/run-with-mise.sh" yarn lint:src "$file_path" 2>&1)"; then
  printf 'check-src-edit: source lint failed in %s\n%s\n' "$target_root" "$output" >&2
  exit 2
fi
