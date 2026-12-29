#!/usr/bin/env bash
# Functional tests for the repository pre-commit hook. The index and propagation cases run in a main checkout, so
# they set the explicit ALLOW_MAIN_CHECKOUT_COMMIT=1 override; the #2008 cases at the end test the refusal itself.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOOK="$ROOT/.githooks/pre-commit"

[ -x "$HOOK" ] || {
  echo "repository pre-commit hook is missing or not executable"
  exit 1
}

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT

git init -q "$tmpdir"
git -C "$tmpdir" config user.name Test
git -C "$tmpdir" config user.email test@example.com
printf 'base\n' > "$tmpdir/base.txt"
git -C "$tmpdir" add base.txt
git -C "$tmpdir" commit -q -m base
mkdir -p "$tmpdir/scripts"

write_index_probe() {
  script="$1"
  printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'git diff --cached --name-only' \
    > "$tmpdir/scripts/$script"
  chmod +x "$tmpdir/scripts/$script"
}

write_index_probe pre-commit-guardrails.sh

alternate_index="$tmpdir/alternate-index"
GIT_INDEX_FILE="$alternate_index" git -C "$tmpdir" read-tree HEAD
printf 'alternate\n' > "$tmpdir/alternate.txt"
GIT_INDEX_FILE="$alternate_index" git -C "$tmpdir" add alternate.txt

observed="$(
  cd "$tmpdir"
  ALLOW_MAIN_CHECKOUT_COMMIT=1 GIT_DIR="$tmpdir/.git" \
    GIT_INDEX_FILE="$alternate_index" \
    bash "$HOOK"
)"

[ "$observed" = "alternate.txt" ] || {
  echo "pre-commit inspected the wrong index: expected alternate.txt, got '$observed'"
  exit 1
}

printf '%s\n' '#!/bin/sh' 'exit 23' > "$tmpdir/scripts/pre-commit-guardrails.sh"
chmod +x "$tmpdir/scripts/pre-commit-guardrails.sh"

set +e
(
  cd "$tmpdir"
  ALLOW_MAIN_CHECKOUT_COMMIT=1 GIT_DIR="$tmpdir/.git" \
    GIT_INDEX_FILE="$alternate_index" \
    bash "$HOOK"
)
status=$?
set -e

[ "$status" -eq 23 ] || {
  echo "pre-commit did not propagate guardrail failure: expected 23, got $status"
  exit 1
}

# #2008: a commit in the main checkout is refused without the override, and one in a linked worktree runs normally.
write_index_probe pre-commit-guardrails.sh
set +e
refusal="$(cd "$tmpdir" && bash "$HOOK" 2>&1)"
status=$?
set -e
[ "$status" -eq 1 ] || { echo "pre-commit allowed a commit in the main checkout (exit $status)"; exit 1; }
printf '%s' "$refusal" | grep -q 'main checkout' || { echo "main-checkout refusal has no explanation: $refusal"; exit 1; }

git -C "$tmpdir" worktree add -q -b feature "$tmpdir/wt" >/dev/null 2>&1
mkdir -p "$tmpdir/wt/scripts"
printf '%s\n' '#!/bin/sh' 'exit 0' > "$tmpdir/wt/scripts/pre-commit-guardrails.sh"
chmod +x "$tmpdir/wt/scripts/pre-commit-guardrails.sh"
(cd "$tmpdir/wt" && bash "$HOOK") || { echo "pre-commit refused a commit in a linked worktree"; exit 1; }

# The staged scheduler fixture must win even when the working copy would pass.
wt="$tmpdir/wt"
cp "$ROOT/scripts/pre-commit-guardrails.sh" "$wt/scripts/"
mkdir -p "$wt/tests/hooks/lib"
for file in tests/hooks/run.sh tests/hooks/lib/{hermetic-env,hook-test-shards,leftover-processes,machine-speed,process-running}.sh \
    scripts/host-verification-lease.sh scripts/run-playwright.sh package.json tests/hooks/run-playwright.test.sh; do
  cp "$ROOT/$file" "$wt/$file"
done
probe="$wt/tests/hooks/hook-test-hermetic-env.test.sh"
printf 'exit 29\n' > "$probe"
git -C "$wt" add scripts tests package.json
printf 'exit 0\n' > "$probe"
status=0
(cd "$wt" && bash "$HOOK") || status=$?
[ "$status" = 29 ] || { echo "pre-commit missed the staged fixture regression (exit $status)"; exit 1; }

echo "ok git-pre-commit"
