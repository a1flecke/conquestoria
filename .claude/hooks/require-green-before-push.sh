#!/usr/bin/env bash
# Claude Code PreToolUse hook — blocks push/PR publication unless the same
# canonical test/build verifier used by the repository pre-push hook passes.

set -u

INPUT=$(cat)
COMMAND=$(printf '%s' "$INPUT" | jq -r '.tool_input.command // empty' 2>/dev/null)

if [ -z "$COMMAND" ]; then
  exit 0
fi
if ! printf '%s' "$COMMAND" | head -1 | grep -qE '(^|[[:space:]&;|])(git[[:space:]]+push|gh[[:space:]]+pr[[:space:]]+(create|merge))([[:space:]]|$)'; then
  exit 0
fi

# The harness runs this hook from CLAUDE_PROJECT_DIR, which is the main checkout even while the session works in a
# linked worktree. Verifying that checkout instead of the session's own tree gates the wrong commit (and trips over
# every sibling worktree nested beneath it), so prefer the worktree that contains the session's cwd from the payload.
PROJECT_DIR="$CLAUDE_PROJECT_DIR"
SESSION_CWD="$(printf '%s' "$INPUT" | jq -r '.cwd // empty' 2>/dev/null)"
if [ -n "$SESSION_CWD" ] && [ -d "$SESSION_CWD" ]; then
  session_root="$(git -C "$SESSION_CWD" rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "$session_root" ] && [ -x "$session_root/scripts/verify-before-push.sh" ]; then
    PROJECT_DIR="$session_root"
  fi
fi
first_line="$(printf '%s' "$COMMAND" | head -1)"
if printf '%s' "$first_line" | grep -qE '^[[:space:]]*cd[[:space:]]+'; then
  cd_path="$(printf '%s' "$first_line" | sed -E 's|^[[:space:]]*cd[[:space:]]+([^ ;&]+).*|\1|')"
  if [ -n "$cd_path" ] && [ -d "$cd_path" ]; then
    PROJECT_DIR="$(cd "$cd_path" && pwd -P)"
  fi
fi

# #1133: a plain `git push` is also verified by the repo's real
# `.githooks/pre-push` hook once this PreToolUse hook lets the tool call
# through -- running the same test+build gate here too would just pay for it
# twice. Defer to that hook when it is actually wired up for this worktree.
# This does not apply to `gh pr create`/`gh pr merge`, which never trigger a
# git pre-push hook, so those always fall through to running the verifier here.
if printf '%s' "$first_line" | grep -qE '(^|[[:space:]&;|])git[[:space:]]+push([[:space:]]|$)'; then
  hooks_path="$(git -C "$PROJECT_DIR" config --worktree --get core.hooksPath 2>/dev/null || true)"
  [ -n "$hooks_path" ] || hooks_path="$(git -C "$PROJECT_DIR" config --get core.hooksPath 2>/dev/null || true)"
  if [ "$hooks_path" = ".githooks" ] && [ -x "$PROJECT_DIR/.githooks/pre-push" ]; then
    exit 0
  fi
fi

VERIFY="$PROJECT_DIR/scripts/verify-before-push.sh"
if [ ! -x "$VERIFY" ]; then
  echo "ERROR: canonical verifier is missing or not executable: $VERIFY" >&2
  exit 2
fi

VERIFY_LOG="$(mktemp)"
trap 'rm -f "$VERIFY_LOG"' EXIT

# This hook's "timeout" in .claude/settings.json (require-green-before-push.test.sh pins the two equal). A timed-out
# PreToolUse hook does not block: the command runs unverified. So the verifier gets a deadline MARGIN seconds before
# that limit and fails closed when it cannot finish in time (queued behind other agents' runs, or a STALL retry).
HOOK_TIMEOUT_SECONDS=1800
VERIFY_DEADLINE_MARGIN_SECONDS=120
# An empty clock read fails closed: a deadline already in the past.
hook_started_at="$(date +%s)"
VERIFY_DEADLINE_EPOCH=$(( ${hook_started_at:-0} + HOOK_TIMEOUT_SECONDS - VERIFY_DEADLINE_MARGIN_SECONDS ))
export VERIFY_DEADLINE_EPOCH

if (cd "$PROJECT_DIR" && "$VERIFY" --regular) >"$VERIFY_LOG" 2>&1; then
  exit 0
fi

{
  echo "ERROR: pre-push verification failed."
  echo "--- last 40 lines of verification output ---"
  tail -n 40 "$VERIFY_LOG"
} >&2
exit 2
