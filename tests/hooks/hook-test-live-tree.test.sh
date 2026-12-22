#!/usr/bin/env bash
# A hook test never reads the `git status` of the live worktree. verify-pr.test.sh and block-commit-on-main.test.sh each
# compared two such readings, while run-test-suite-classification.test.sh adds a directory to the worktree for the length
# of one Vitest run. Hook tests run in parallel shards, so either failed whenever they overlapped, on any branch.
# tests/hooks/run.sh puts an auditing git (lib/live-tree-bin/git) first on PATH and fails the reader on every run:
#   1. a test that reads the live worktree's status fails and is named, also from a subdirectory and with -c options;
#   2. a test that reads the status of its own repository passes, and so do other git commands on the live worktree;
#   3. a runner started inside a hook test keeps the real git: naming the outer shim as the real one re-ran it forever;
#   4. no hook test runs a status script from the live worktree. Those read its `git status` only once it has a finished
#      durable result, so the audit above sees it only after somebody ran the full suite there, and then on every push.

set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

iso="$tmp/iso"
mkdir -p "$iso/tests/hooks" "$iso/scripts" "$tmp/bin" "$tmp/runtmp"
cp "$ROOT/tests/hooks/run.sh" "$iso/tests/hooks/run.sh"
cp -R "$ROOT/tests/hooks/lib" "$iso/tests/hooks/lib"
cp "$ROOT/scripts/host-verification-lease.sh" "$iso/scripts/host-verification-lease.sh"
printf '#!/bin/sh\nexit 0\n' > "$tmp/bin/yarn"
chmod +x "$tmp/bin/yarn"
git -C "$iso" init -q

cat > "$iso/tests/hooks/reads-live.test.sh" <<'FIXTURE'
#!/usr/bin/env bash
cd "$(dirname "$0")" && git status --porcelain >/dev/null
FIXTURE
cat > "$iso/tests/hooks/reads-live-by-path.test.sh" <<'FIXTURE'
#!/usr/bin/env bash
git -c core.quotepath=off -C "$(dirname "$0")/.." status --porcelain=v1 >/dev/null
FIXTURE
cat > "$iso/tests/hooks/reads-own.test.sh" <<'FIXTURE'
#!/usr/bin/env bash
set -e
own="$(mktemp -d)"
git -C "$own" init -q
[ "$(touch "$own/a"; git -C "$own" status --porcelain)" = '?? a' ]
git -C "$(dirname "$0")" rev-parse --show-toplevel >/dev/null
rm -rf "$own"
FIXTURE
printf '1 reads-live-by-path.test.sh\n1 reads-live.test.sh\n1 reads-own.test.sh\n' > "$iso/tests/hooks/time-budgets.txt"

# This test already runs behind the outer runner's shim, so the inner runner is case 3: with a recursion it never returns.
( status=0
  env -u CI PATH="$tmp/bin:$PATH" TMPDIR="$tmp/runtmp" bash "$iso/tests/hooks/run.sh" > "$tmp/out" 2>&1 || status=$?
  echo "$status" > "$tmp/status" ) &
runner=$!
for _ in {1..600}; do [ -s "$tmp/status" ] && break; kill -0 "$runner" 2>/dev/null || break; sleep 0.05; done
if [ ! -s "$tmp/status" ]; then
  kill "$runner" 2>/dev/null || true
  fail "3: the inner runner did not finish (does the shim run itself?): $(cat "$tmp/out")"
fi
wait "$runner" || true

[ "$(cat "$tmp/status")" -ne 0 ] || fail "1: a test that read the live worktree's status passed: $(cat "$tmp/out")"
for name in reads-live reads-live-by-path; do
  grep -q "^$name.test.sh: read the git status of the live worktree" "$tmp/out" || fail "1: $name was not named: $(cat "$tmp/out")"
  grep -q "^FAIL $name.test.sh" "$tmp/out" || fail "1: $name was not marked FAIL: $(cat "$tmp/out")"
done
echo "ok 1: a read of the live worktree's git status fails the test that made it"
grep -q '^PASS reads-own.test.sh' "$tmp/out" || fail "2: a test that read only its own repository failed: $(cat "$tmp/out")"
echo "ok 2: a repository of the test's own, and other git commands on the live one, are fine"

# 3, on its own terms too: a shim that names itself as the real git is refused by construction.
real="$(HOOKS_DIR="$iso/tests/hooks" HOOK_TEST_REAL_GIT=/real/git sh -c '. "$HOOKS_DIR/lib/hermetic-env.sh"; hook_test_live_tree_audit "$1"; printf %s "$HOOK_TEST_REAL_GIT"' _ "$tmp/x")"
[ "$real" = /real/git ] || fail "3: a nested runner replaced the real git with '$real'"
echo "ok 3: a nested runner keeps the real git"

# 4. Names every hook test in a directory that runs a status script from the live worktree, directly or by a variable.
live_status_readers() {
  for file in "$1"/*.test.sh; do
    [ "$(basename "$file")" != hook-test-live-tree.test.sh ] || continue # its fixtures spell the pattern out
    readers='scripts/(verify-local-status|read-durable-test-result)\.sh'
    names="$(sed -nE "s#^([A-Z_]+)=\"\\\$ROOT/$readers\".*#\\1#p" "$file" | tr '\n' '|')"
    pattern="cd \"\\\$ROOT\" && [^|;]*$readers|sh \"\\\$ROOT/$readers\""
    [ -z "$names" ] || pattern="$pattern|sh \"\\\$(${names%|})\""
    if grep -Eq "$pattern" "$file"; then basename "$file"; fi
  done
}
mkdir -p "$tmp/readers"
printf 'out="$(cd "$ROOT" && sh scripts/verify-local-status.sh --json)"\n' > "$tmp/readers/by-cd.test.sh"
printf 'S="$ROOT/scripts/verify-local-status.sh"\nout="$(FOO=1 sh "$S")"\n' > "$tmp/readers/by-name.test.sh"
printf 'sh "$ROOT/scripts/read-durable-test-result.sh" full\n' > "$tmp/readers/by-path.test.sh"
printf 'R="$ROOT/scripts/read-durable-test-result.sh"\ncp "$R" "$repo/scripts/"\n( cd "$repo" && sh scripts/read-durable-test-result.sh full )\n' > "$tmp/readers/own-copy.test.sh"
[ "$(live_status_readers "$tmp/readers" | tr '\n' ' ')" = 'by-cd.test.sh by-name.test.sh by-path.test.sh ' ] ||
  fail "4: the scan named the wrong fixtures: $(live_status_readers "$tmp/readers")"
found="$(live_status_readers "$ROOT/tests/hooks")"
[ -z "$found" ] || fail "4: these run a status script from the live worktree; use lib/scripts-copy.sh: $found"
echo "ok 4: every hook test runs the status scripts from a repository of its own"
