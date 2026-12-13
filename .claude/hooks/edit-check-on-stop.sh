#!/usr/bin/env bash
# Stop hook -- the edit-time check, once per turn that changed something (#2000).
#
# Runs scripts/edit-check.mjs --if-changed in the session's worktree: an incremental type check plus the tests nearest
# the changed files. When the tree is the one the last check saw, it does nothing. On a failure it exits 2, so the
# agent is told the errors and keeps working in the same turn instead of finding them at the push gate.
#
# Never blocks twice in a row: when the stop is already a continuation caused by a Stop hook (`stop_hook_active`),
# it exits 0. Set CONQUESTORIA_EDIT_CHECK=off to disable it. Anything other than a failed check (a missing script,
# a crash) is reported on stderr without blocking.
#
# Hook contract: input arrives as JSON on stdin. See .claude/rules/hooks-and-tooling.md.

INPUT=$(cat 2>/dev/null || true)
[ "${CONQUESTORIA_EDIT_CHECK:-}" = "off" ] && exit 0
[ "$(printf '%s' "$INPUT" | jq -r '.stop_hook_active // false' 2>/dev/null)" = "true" ] && exit 0

DIR="$(printf '%s' "$INPUT" | jq -r '.cwd // empty' 2>/dev/null)"
[ -n "$DIR" ] && [ -d "$DIR" ] || DIR="${CLAUDE_PROJECT_DIR:-$PWD}"
TOP=$(git -C "$DIR" rev-parse --show-toplevel 2>/dev/null) || exit 0
[ -f "$TOP/scripts/edit-check.mjs" ] && [ -x "$TOP/scripts/run-with-mise.sh" ] || exit 0

OUT=$(cd "$TOP" && ./scripts/run-with-mise.sh node scripts/edit-check.mjs --if-changed 2>&1)
STATUS=$?
case "$STATUS" in
  0) exit 0 ;;
  1)
    {
      echo "Edit-time check (#2000) failed for this turn's changes in $TOP:"
      printf '%s\n' "$OUT"
    } >&2
    exit 2
    ;;
  *)
    echo "edit-check-on-stop: the edit-time check could not run (exit $STATUS); not blocking." >&2
    printf '%s\n' "$OUT" | tail -n 10 >&2
    exit 0
    ;;
esac
