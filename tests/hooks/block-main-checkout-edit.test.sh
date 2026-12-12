#!/usr/bin/env bash
# Smoke test (#2008): block-main-checkout-edit.sh refuses a write in the project's main checkout and allows one in a
# linked worktree, outside any repository, or in an unrelated repository.
set -u
HOOK="$(cd "$(dirname "$0")/../.." && pwd)/.claude/hooks/block-main-checkout-edit.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fail=0

git_q() { git -c init.defaultBranch=main -c user.email=t@example.com -c user.name=t "$@" >/dev/null 2>&1; }
main="$tmp/project"; mkdir -p "$main"
git_q -C "$main" init
printf 'x\n' > "$main/README.md"
git_q -C "$main" add README.md
git_q -C "$main" commit -m init
git_q -C "$main" worktree add -b feature "$tmp/wt"
other="$tmp/other"; mkdir -p "$other"; git_q -C "$other" init
mkdir -p "$tmp/plain"

run() { # run <expected rc> <project dir> <file path> <label>
  local out rc
  out=$(jq -n --arg p "$3" '{tool_name:"Edit",tool_input:{file_path:$p}}' | CLAUDE_PROJECT_DIR="$2" bash "$HOOK" 2>&1); rc=$?
  if [ "$rc" != "$1" ]; then echo "FAIL ($4): expected exit $1, got $rc: $out"; fail=1; fi
}

# Blocked: the main checkout, whichever directory the session started in, and a new file in a new directory.
run 2 "$tmp/wt" "$main/README.md" 'edit in the main checkout from a worktree session'
run 2 "$main" "$main/src/new/file.ts" 'new file under a new directory in the main checkout'
# Allowed: the linked worktree, outside any repository, an unrelated repository, the main repo's .git dir.
run 0 "$tmp/wt" "$tmp/wt/README.md" 'edit in a linked worktree'
run 0 "$tmp/wt" "$tmp/plain/notes.md" 'file outside any repository'
run 0 "$tmp/wt" "$other/file.md" 'file in an unrelated repository'
run 0 "$tmp/wt" "$main/.git/info/exclude" 'file inside the .git directory'
# No path at all (another tool's payload) passes.
out=$(printf '{"tool_name":"Bash","tool_input":{"command":"ls"}}' | CLAUDE_PROJECT_DIR="$tmp/wt" bash "$HOOK" 2>&1) || { echo "FAIL: payload without a path: $out"; fail=1; }
# NotebookEdit uses notebook_path.
out=$(jq -n --arg p "$main/n.ipynb" '{tool_name:"NotebookEdit",tool_input:{notebook_path:$p}}' | CLAUDE_PROJECT_DIR="$tmp/wt" bash "$HOOK" 2>&1); rc=$?
[ "$rc" = 2 ] || { echo "FAIL: NotebookEdit in the main checkout exited $rc"; fail=1; }

[ "$fail" = 0 ] && echo "ok block-main-checkout-edit"
exit "$fail"
