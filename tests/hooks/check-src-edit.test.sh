#!/usr/bin/env bash
# Smoke test: check-src-edit.sh must exit 2 with feedback when a Write/Edit
# under src/ fails lint, using the configuration in the edited worktree.
set -u
HOOK="$(cd "$(dirname "$0")/../.." && pwd)/.claude/hooks/check-src-edit.sh"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail=0

run_hook() {
  local file="$1"
  echo "{\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"$file\"}}" \
    | bash "$HOOK" 2>&1
}

expect_block() {
  local file="$1" name="$2"
  out="$(run_hook "$file")"; rc=$?
  if [ "$rc" != "2" ]; then
    echo "expected exit 2 for $name ($file), got $rc"; echo "$out"; fail=1
  fi
}

expect_allow() {
  local file="$1" name="$2"
  out="$(run_hook "$file")"; rc=$?
  if [ "$rc" != "0" ]; then
    echo "expected exit 0 for $name ($file), got $rc"; echo "$out"; fail=1
  fi
}

origin="$tmp/hook repository"
sibling="$tmp/linked worktree"
git init -q "$origin" || exit 1
git -C "$origin" -c user.name=Fixture -c user.email=fixture@example.com commit -q --allow-empty -m init || exit 1
git -C "$origin" worktree add -q -b lint-fixture "$sibling" || exit 1
mkdir -p "$origin/.claude/hooks" "$sibling/scripts" "$sibling/src" "$sibling/tests"
cp "$HOOK" "$origin/.claude/hooks/check-src-edit.sh"
HOOK="$origin/.claude/hooks/check-src-edit.sh"

cat > "$sibling/scripts/run-with-mise.sh" <<'EOF'
#!/usr/bin/env bash
set -eu
[ "$#" -eq 3 ] && [ "$1" = yarn ] && [ "$2" = lint:src ] || exit 64
case "$3" in
  "$(cd "$(dirname "$0")/.." && pwd -P)/src/has space.tsx") exit 0 ;;
  *) printf '%s:2:1 conquestoria/fixture Do not mutate state.\n' "$3" >&2; exit 1 ;;
esac
EOF
chmod +x "$sibling/scripts/run-with-mise.sh"
touch "$sibling/src/has space.tsx" "$sibling/src/violation.ts" "$sibling/tests/ignored.ts"

expect_allow "$sibling/src/has space.tsx" "typed lint from the edited file's worktree"
expect_allow "$sibling/tests/ignored.ts" "typed lint ignores test files"
expect_allow "$sibling/src/missing.ts" "typed lint ignores a missing file"

foreign="$tmp/foreign repository"
git init -q "$foreign" || exit 1
mkdir -p "$foreign/src"
touch "$foreign/src/ignored.ts"
expect_allow "$foreign/src/ignored.ts" "typed lint ignores another repository"
expect_block "$sibling/src/violation.ts" "typed lint violation"
case "$out" in
  *'conquestoria/fixture Do not mutate state.'*) ;;
  *) echo "expected typed lint diagnostic, got $out"; fail=1 ;;
esac
out="$(jq -n --arg cwd "$sibling" '{cwd: $cwd, tool_input: {file_path: "src/has space.tsx"}}' | bash "$HOOK" 2>&1)"; rc=$?
if [ "$rc" != 0 ]; then
  echo "expected the hook to resolve a relative path using payload cwd, got $rc ($out)"
  fail=1
fi

exit "$fail"
