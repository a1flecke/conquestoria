#!/usr/bin/env bash
# Antigravity PreToolUse hook for subagent/swarm/workflow tools.
#
# Conquestoria policy (CLAUDE.md / GEMINI.md) runs coding and research tasks inline by
# default:
#   - 'browser' and 'image-generator' subagents are allowed automatically.
#   - 'research' and 'self' subagents via invoke_subagent require explicit user opt-in
#     (decision: "force_ask").
#   - define_subagent, swarm, run_workflow, and other subagent types remain denied.

set -u

INPUT="$(cat)"
TOOL_NAME="$(printf '%s' "$INPUT" | jq -r '.toolCall.name // empty' 2>/dev/null || true)"
TYPE_NAME="$(printf '%s' "$INPUT" | jq -r '.toolCall.args.TypeName // .toolCall.args.typeName // empty' 2>/dev/null || true)"

if [ "$TOOL_NAME" = "invoke_subagent" ]; then
  case "$TYPE_NAME" in
    browser|image-generator)
      printf '{"decision":"allow"}\n'
      exit 0
      ;;
    research|self)
      ASK_REASON="Spawning Antigravity '${TYPE_NAME}' subagent requires explicit user opt-in (#2250). Confirm read-only scope (research) or disjoint file ownership with no concurrent Vitest/build runs (self)."
      jq -n --arg reason "$ASK_REASON" '{decision: "force_ask", reason: $reason}'
      exit 0
      ;;
  esac
fi

REASON="Conquestoria policy (CLAUDE.md / GEMINI.md) blocks '${TOOL_NAME:-subagent}'${TYPE_NAME:+ (TypeName='${TYPE_NAME}')}. Only 'browser'/'image-generator' (auto-allowed) and user-approved 'research'/'self' subagents (via invoke_subagent) are permitted."
jq -n --arg reason "$REASON" '{decision: "deny", reason: $reason}'
exit 0
