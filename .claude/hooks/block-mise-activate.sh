#!/usr/bin/env bash
# PreToolUse hook -- blocks running `mise activate` (#2008).
#
# CLAUDE.md: always `./scripts/run-with-mise.sh <cmd>`, never `eval "$(mise activate bash)" && <cmd>`. Activation
# resolves tools for the shell's directory, not the worktree, and its PATH hooks do not run in a non-interactive
# shell, so commands can silently use the wrong Node or Yarn. The parity checker keeps the instruction out of docs;
# this keeps it out of commands.
#
# Only a `mise activate` in command position is blocked: the start of the command, after a separator, inside
# `$(...)` or backticks, or after a wrapper such as `eval`. Searching for the phrase (`rg "mise activate" docs`) and
# commit or PR text that mentions it stay allowed.
#
# Hook contract: tool input arrives as JSON on stdin (NOT in CLAUDE_TOOL_INPUT).
# See .claude/rules/hooks-and-tooling.md.

INPUT=$(cat)
COMMAND=$(printf '%s' "$INPUT" | jq -r '.tool_input.command // empty' 2>/dev/null)
[ -n "$COMMAND" ] || exit 0

# git/gh/pr-body commands may mention the phrase in a message or body: scan only the first line, quotes removed.
if printf '%s' "$COMMAND" | grep -qE '^[[:space:]]*(git|gh)[[:space:]]|pr-body\.sh'; then
  SCAN="$(printf '%s' "$COMMAND" | head -n 1 | sed -E "s/'[^']*'//g; s/\"[^\"]*\"//g")"
else
  SCAN="$COMMAND"
fi

CMDPOS='(^|[;&|`]|\$\(|(eval|sudo|env|exec|then|do|else)[[:space:]])[[:space:]]*'
if printf '%s' "$SCAN" | grep -qE "${CMDPOS}mise[[:space:]]+activate([[:space:]]|\$|[)\"'])"; then
  cat >&2 <<'EOF'
ERROR: `mise activate` is not how commands run in this repository.

Run the command through the worktree runner instead, which resolves this worktree's tools:
  ./scripts/run-with-mise.sh yarn <cmd>
or use a fixed task: ./scripts/dev.sh <task>. See CLAUDE.md "Commands".
EOF
  exit 2
fi

exit 0
