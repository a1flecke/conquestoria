#!/usr/bin/env bash
# Regression tests for composable clean-HEAD build + durable full-suite proofs:
#   1. clean `yarn build` (run-verified-build.sh) + unfiltered `yarn test:durable`
#      satisfy both `verify-before-push.sh --regular` and `verify-pr.sh` without
#      re-running tests or build in the foreground lane;
#   2. a FILTERED durable full run never grants a `test:full` capability proof;
#   3. a dirty tree during build or durable test grants no capability proof;
#   4. a failing build clears any previous `build.status` stamp.

set -eu
unset CI VERIFY_REUSE_PROOF VERIFY_PR_MAX_SECONDS VERIFY_PR_HARD_MAX_SECONDS HVL_CAPACITY_LANE || true

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

repo="$tmp/repo"
bin="$tmp/bin"
mkdir -p "$repo/scripts" "$bin"

cp "$ROOT/scripts/run-verified-build.sh" \
   "$ROOT/scripts/run-durable-test-suite.sh" \
   "$ROOT/scripts/read-verification-proof.sh" \
   "$ROOT/scripts/verify-pr.sh" \
   "$ROOT/scripts/verify-before-push.sh" \
   "$ROOT/scripts/run-under-host-lease.sh" \
   "$ROOT/scripts/host-verification-lease.sh" \
   "$repo/scripts/"

cat > "$repo/scripts/run-with-mise.sh" <<'EOF'
#!/bin/sh
exec "$@"
EOF
cat > "$repo/scripts/run-test-suite.sh" <<'EOF'
#!/bin/sh
[ -n "${DIRTY_DURING_TEST:-}" ] && printf 'dirty\n' > "$DIRTY_DURING_TEST"
exit 0
EOF
printf 'export default {};\n' > "$repo/scripts/run-with-timeout.mjs"
printf 'process.exit(0);\n' > "$repo/scripts/version-sw-cache.mjs"
printf 'process.exit(0);\n' > "$repo/scripts/assert-no-e2e-runtime.mjs"
chmod +x "$repo/scripts/"*.sh

cat > "$bin/tsc" <<'EOF'
#!/bin/sh
[ -n "${DIRTY_DURING_BUILD:-}" ] && printf 'dirty\n' > "$DIRTY_DURING_BUILD"
[ "${FAIL_BUILD:-0}" = "1" ] && exit 1
exit 0
EOF
cat > "$bin/vite" <<'EOF'
#!/bin/sh
exit 0
EOF
cat > "$bin/node" <<'EOF'
#!/bin/sh
exit 0
EOF
cat > "$bin/yarn" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$YARN_LOG"
exit 0
EOF
chmod +x "$bin/tsc" "$bin/vite" "$bin/node" "$bin/yarn"

printf '.verification/\n' > "$repo/.gitignore"
printf 'v1\n' > "$repo/app.txt"
git_repo() { git -C "$repo" -c user.name=t -c user.email=t@example.invalid "$@"; }
git_repo init -q
git_repo add -A
git_repo commit -qm init

export PATH="$bin:$PATH"
export YARN_LOG="$tmp/yarn.log"
export HOST_VERIFICATION_LEASE_ROOT="$tmp/lease/push-verification-lease"

fail() { echo "FAIL: $*" >&2; exit 1; }

# --- 1. Clean build + unfiltered durable full suite satisfy push gate & verify:pr ---
( cd "$repo" && sh scripts/run-verified-build.sh ) || fail "1: clean build failed"
[ -f "$repo/.verification/build.status" ] || fail "1: build.status was not written"
grep -Fxq 'capabilities=build' "$repo/.verification/build.status" || fail "1: build.status missing capabilities=build"

( cd "$repo" && sh scripts/run-durable-test-suite.sh full --no-lease -- sh scripts/run-test-suite.sh full ) > /dev/null 2>&1 \
  || fail "1: clean durable full run failed"
grep -Fxq 'capabilities=test:full' "$repo/.verification/full-suite.status" \
  || fail "1: unfiltered clean durable full run did not stamp capabilities=test:full"

( cd "$repo" && sh scripts/read-verification-proof.sh build test:regular ) > "$tmp/proof.out" 2>&1 \
  || fail "1: composable proofs did not satisfy build + test:regular"
grep -Fxq 'STATUS: satisfied' "$tmp/proof.out" || fail "1: missing STATUS: satisfied"

# Push gate reuses composable proof without calling yarn test:regular or yarn build
: > "$YARN_LOG"
( cd "$repo" && sh scripts/verify-before-push.sh --regular ) > "$tmp/push.out" 2>&1 \
  || fail "1: push gate failed with valid composable proofs"
[ ! -s "$YARN_LOG" ] || fail "1: push gate ran yarn despite valid composable proofs: $(cat "$YARN_LOG")"
grep -Fq 'composable proof' "$tmp/push.out" || fail "1: push gate did not report composable proof reuse"

# verify:pr reuses composable proofs without running cold build or test:durable
: > "$YARN_LOG"
( cd "$repo" && sh scripts/verify-pr.sh ) > "$tmp/vpr.out" 2>&1 \
  || fail "1: verify-pr failed with valid composable proofs"
[ ! -s "$YARN_LOG" ] || fail "1: verify-pr ran yarn despite valid composable proofs: $(cat "$YARN_LOG")"
grep -Fxq 'capabilities=build,test:full' "$repo/.verification/pr-verification.status" \
  || fail "1: verify-pr did not emit pr-verification.status after reusing composable proofs"
echo "ok 1: composable clean-HEAD build + full-suite proofs satisfy push gate and verify:pr"

# --- 2. Filtered durable full run must NEVER grant test:full proof ------------
rm -f "$repo/.verification/pr-verification.status" "$repo/.verification/full-suite.status"
( cd "$repo" && sh scripts/run-durable-test-suite.sh full --no-lease -- sh scripts/run-test-suite.sh full tests/foo.test.ts ) > /dev/null 2>&1 \
  || fail "2: filtered durable run failed"
grep -Fxq 'capabilities=' "$repo/.verification/full-suite.status" \
  || fail "2: filtered durable run wrongly stamped a capability!"
if ( cd "$repo" && sh scripts/read-verification-proof.sh test:regular ) > /dev/null 2>&1; then
  fail "2: filtered durable run satisfied test:regular!"
fi
echo "ok 2: filtered durable run is rejected as a full-suite proof"

# --- 3. Dirty tree during build or durable run grants no proof ----------------
rm -f "$repo/.verification/build.status" "$repo/.verification/full-suite.status"
( cd "$repo" && DIRTY_DURING_BUILD="$repo/mid-build.txt" sh scripts/run-verified-build.sh ) || fail "3: build failed"
[ ! -f "$repo/.verification/build.status" ] || fail "3: dirty-during-build wrote build.status"
rm -f "$repo/mid-build.txt"

( cd "$repo" && DIRTY_DURING_TEST="$repo/mid-test.txt" sh scripts/run-durable-test-suite.sh full --no-lease -- sh scripts/run-test-suite.sh full ) > /dev/null 2>&1 \
  || fail "3: durable test failed"
grep -Fxq 'capabilities=' "$repo/.verification/full-suite.status" \
  || fail "3: dirty-during-test wrongly stamped capabilities"
rm -f "$repo/mid-test.txt"
echo "ok 3: dirty tree during build or durable run grants no proof"

# --- 4. Failing build clears stale build.status ------------------------------
( cd "$repo" && sh scripts/run-verified-build.sh ) || fail "4: clean build failed"
[ -f "$repo/.verification/build.status" ] || fail "4: build.status missing after clean build"
if ( cd "$repo" && FAIL_BUILD=1 sh scripts/run-verified-build.sh ); then
  fail "4: failing build exited 0"
fi
[ ! -f "$repo/.verification/build.status" ] || fail "4: failing build left stale build.status behind"
echo "ok 4: failing build clears stale build.status"

echo "ALL PASS"
