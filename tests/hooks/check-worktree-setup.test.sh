#!/usr/bin/env bash
# Smoke test (#2008): check-worktree-setup.sh reports a main-checkout session and an unwired worktree with the fix,
# stays quiet for a wired one, and always exits 0. mise trust is checked only when mise is installed; the fixture
# repositories have no mise.toml, so that branch is not exercised here.
set -u
HOOK="$(cd "$(dirname "$0")/../.." && pwd)/.claude/hooks/check-worktree-setup.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fail=0

git_q() { git -c init.defaultBranch=main -c user.email=t@example.com -c user.name=t "$@" >/dev/null 2>&1; }
main="$tmp/project"; mkdir -p "$main"
git_q -C "$main" init
printf 'x\n' > "$main/README.md"
git_q -C "$main" add README.md
git_q -C "$main" commit -m init
git_q -C "$main" worktree add -b feature "$tmp/wt"

session() { printf '{}' | CLAUDE_PROJECT_DIR="$1" bash "$HOOK" 2>&1; }

out=$(session "$main"); rc=$?
[ "$rc" = 0 ] || { echo "FAIL: main-checkout session exited $rc"; fail=1; }
printf '%s' "$out" | grep -q 'main checkout' || { echo "FAIL: main checkout not reported: $out"; fail=1; }
printf '%s' "$out" | grep -q 'EnterWorktree' || { echo "FAIL: main checkout report has no fix: $out"; fail=1; }

out=$(session "$tmp/wt"); rc=$?
[ "$rc" = 0 ] || { echo "FAIL: unwired worktree session exited $rc"; fail=1; }
printf '%s' "$out" | grep -q 'setup-git-hooks.sh' || { echo "FAIL: unwired hooks not reported: $out"; fail=1; }

git -C "$tmp/wt" config extensions.worktreeConfig true
git -C "$tmp/wt" config --worktree core.hooksPath .githooks
out=$(session "$tmp/wt"); rc=$?
[ "$rc" = 0 ] || { echo "FAIL: wired worktree session exited $rc"; fail=1; }
[ -z "$out" ] || { echo "FAIL: wired worktree should print nothing: $out"; fail=1; }

out=$(session "$tmp"); rc=$?
[ "$rc" = 0 ] && [ -z "$out" ] || { echo "FAIL: non-repository session should be silent and exit 0 (rc=$rc): $out"; fail=1; }

[ "$fail" = 0 ] && echo "ok check-worktree-setup"
exit "$fail"
