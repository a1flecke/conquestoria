#!/usr/bin/env bash
# PreToolUse hook -- refuses file writes inside this project's main checkout (#2008).
#
# CLAUDE.md "Worktree Policy": all implementation work happens in a linked git worktree, never the main checkout
# (whatever branch it is on). block-commit-on-main.sh only stops commits on `main`; this stops the edit itself.
#
# A target is in the main checkout when its repository's git dir equals its common dir (a linked worktree has its
# own git dir under the common one) and that common dir is this project's. Files outside any repository (scratch
# space, /tmp/pr-bodies, user config) and files in other repositories are not affected.
#
# Hook contract: tool input arrives as JSON on stdin (NOT in CLAUDE_TOOL_INPUT).
# See .claude/rules/hooks-and-tooling.md.

INPUT=$(cat)
FILE_PATH=$(printf '%s' "$INPUT" | jq -r '.tool_input.file_path // .tool_input.notebook_path // empty' 2>/dev/null)
[ -n "$FILE_PATH" ] || exit 0

# The nearest existing directory of the target (it may be a new file in a new directory).
DIR=$(dirname "$FILE_PATH")
while [ ! -d "$DIR" ] && [ "$DIR" != "/" ] && [ "$DIR" != "." ]; do DIR=$(dirname "$DIR"); done
[ -d "$DIR" ] || exit 0

git_abs() { git -C "$1" rev-parse --path-format=absolute "$2" 2>/dev/null; }

TARGET_GIT_DIR=$(git_abs "$DIR" --git-dir) || exit 0
TARGET_COMMON=$(git_abs "$DIR" --git-common-dir) || exit 0
[ -n "$TARGET_GIT_DIR" ] && [ -n "$TARGET_COMMON" ] || exit 0
# Inside .git itself there is no work tree; nothing to protect here.
git -C "$DIR" rev-parse --show-toplevel >/dev/null 2>&1 || exit 0

PROJECT_DIR="${CLAUDE_PROJECT_DIR:-$(printf '%s' "$INPUT" | jq -r '.cwd // empty' 2>/dev/null)}"
[ -n "$PROJECT_DIR" ] || PROJECT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
PROJECT_COMMON=$(git_abs "$PROJECT_DIR" --git-common-dir) || exit 0

if [ "$TARGET_COMMON" = "$PROJECT_COMMON" ] && [ "$TARGET_GIT_DIR" = "$TARGET_COMMON" ]; then
  TOP=$(git -C "$DIR" rev-parse --show-toplevel 2>/dev/null)
  cat >&2 <<EOF
ERROR: '$FILE_PATH' is in the main checkout ($TOP), not a linked worktree.

All implementation work happens in a git worktree (CLAUDE.md "Worktree Policy"). Create one with the EnterWorktree
tool (or \`git worktree add\` off origin/main), run ./scripts/setup-git-hooks.sh there, and edit the file in it.
EOF
  exit 2
fi

exit 0
