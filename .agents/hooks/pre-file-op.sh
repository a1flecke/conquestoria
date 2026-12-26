#!/usr/bin/env bash
# Antigravity PreToolUse hook for file read/write/edit tools.
#
# Enforces the .claude/settings.json protections:
#   - deny any access to ~/.gemini/.env and ~/.gemini/oauth_creds.json (Gemini credentials)
#   - force_ask on writes/edits to user-level MCP client configs (~/.gemini/config/mcp_config.json, ~/.gemini/settings.json, ~/.claude.json, ~/.codex/config.toml)

set -u

INPUT="$(cat)"
TOOL_NAME="$(printf '%s' "$INPUT" | jq -r '.toolCall.name // empty' 2>/dev/null || true)"
FILE_PATH="$(printf '%s' "$INPUT" | jq -r '.toolCall.args.Path // .toolCall.args.AbsolutePath // .toolCall.args.TargetFile // .toolCall.args.file_path // empty' 2>/dev/null || true)"

if [ -z "$FILE_PATH" ]; then
  printf '{"decision":"allow"}\n'
  exit 0
fi

# Normalize leading ~/ to $HOME/ for consistent matching.
case "$FILE_PATH" in
  "~/"*) NORMALIZED_PATH="${HOME}/${FILE_PATH#~/}" ;;
  *) NORMALIZED_PATH="$FILE_PATH" ;;
esac

# Gemini credential files (see .claude/rules/github-mcp-podman.md).
case "$NORMALIZED_PATH" in
  */.gemini/.env|*/.gemini/oauth_creds.json)
    jq -n --arg reason "Accessing '$FILE_PATH' is forbidden: it holds a Gemini credential (see .claude/rules/github-mcp-podman.md)." \
      '{decision: "deny", reason: $reason}'
    exit 0
    ;;
esac

case "$TOOL_NAME" in
  write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content)
    # #2008: delegate the main-checkout refusal to the canonical Claude hook (single source of truth).
    MAIN_HOOK="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/.claude/hooks/block-main-checkout-edit.sh"
    if [ -x "$MAIN_HOOK" ]; then
      SESSION_CWD="$(printf '%s' "$INPUT" | jq -r '.cwd // .workspacePaths[0] // empty' 2>/dev/null || true)"
      if ! MAIN_ERR="$(jq -n --arg p "$NORMALIZED_PATH" '{tool_name: "Edit", tool_input: {file_path: $p}}' \
          | CLAUDE_PROJECT_DIR="${SESSION_CWD:-$PWD}" "$MAIN_HOOK" 2>&1 >/dev/null)"; then
        jq -n --arg reason "$MAIN_ERR" '{decision: "deny", reason: $reason}'
        exit 0
      fi
    fi
    case "$NORMALIZED_PATH" in
      */.gemini/settings.json|*/.gemini/config/mcp_config.json|*/.claude.json|*/.codex/config.toml)
        jq -n --arg reason "Modifying '$FILE_PATH' (user-level agent MCP client config) requires explicit human authorization in this conversation (see .claude/rules/github-mcp-podman.md and .claude/rules/spanner-code-graph.md)." \
          '{decision: "force_ask", reason: $reason}'
        exit 0
        ;;
    esac
    ;;
esac

printf '{"decision":"allow"}\n'
exit 0
