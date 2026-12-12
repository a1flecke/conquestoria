#!/usr/bin/env bash
# SessionStart hook -- reports worktree setup that is missing, with the fix (#2008).
#
# CLAUDE.md "Worktree Policy" asks for three things the push gate only notices much later:
#   1. work happens in a linked worktree, not the main checkout;
#   2. the worktree's hooks are wired: `git config --worktree --get core.hooksPath` is `.githooks`;
#   3. the worktree's mise.toml is trusted.
# Output on stdout is added to the session's context. It never blocks: it always exits 0.
#
# The session directory comes from CLAUDE_PROJECT_DIR, else the payload's `cwd`, else the current directory.

INPUT=$(cat 2>/dev/null || true)
DIR="${CLAUDE_PROJECT_DIR:-$(printf '%s' "$INPUT" | jq -r '.cwd // empty' 2>/dev/null)}"
[ -n "$DIR" ] && [ -d "$DIR" ] || DIR="$PWD"

TOP=$(git -C "$DIR" rev-parse --show-toplevel 2>/dev/null) || exit 0
GIT_DIR=$(git -C "$DIR" rev-parse --path-format=absolute --git-dir 2>/dev/null)
COMMON=$(git -C "$DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)

notes=()
if [ "$GIT_DIR" = "$COMMON" ]; then
  notes+=("This session is in the main checkout ($TOP). Create a worktree with the EnterWorktree tool before writing any code; edits here are refused by block-main-checkout-edit.sh.")
else
  HOOKS_PATH=$(git -C "$TOP" config --worktree --get core.hooksPath 2>/dev/null || true)
  if [ "$HOOKS_PATH" != ".githooks" ]; then
    notes+=("core.hooksPath for this worktree is '${HOOKS_PATH:-unset}', not '.githooks'. Fix: ./scripts/setup-git-hooks.sh")
  fi
  if [ -f "$TOP/mise.toml" ] && command -v mise >/dev/null 2>&1; then
    HOME_TOP="$TOP"
    case "$TOP" in "$HOME"/*) HOME_TOP="~${TOP#"$HOME"}" ;; esac
    STATUS=$(cd "$TOP" && mise trust --show 2>/dev/null | awk -F': ' -v a="$TOP" -v b="$HOME_TOP" '$1 == a || $1 == b { print $2 }' | tail -n 1)
    if [ "$STATUS" != "trusted" ]; then
      notes+=("$TOP/mise.toml is not trusted (status: ${STATUS:-unknown}). Fix: mise trust $TOP/mise.toml")
    fi
  fi
fi

if [ "${#notes[@]}" -gt 0 ]; then
  echo "Worktree setup check (#2008):"
  for note in "${notes[@]}"; do echo "- $note"; done
fi
exit 0
