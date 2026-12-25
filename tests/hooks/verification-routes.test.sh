#!/usr/bin/env bash
# Verification route inventory (#2085): every entry point that starts Vitest or a browser is listed with how it is
# admitted on a shared host, and the claim is checked (scripts/check-verification-routes.mjs). The repo passes; each
# kind of drift fails. Also: run-with-capacity-slot.sh runs its command as one scheduler job.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TOOL="$ROOT/scripts/check-verification-routes.mjs"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail() { echo "FAIL: $*" >&2; [ -f "$tmp/out" ] && cat "$tmp/out" >&2; exit 1; }
run_node() {
  if command -v node >/dev/null 2>&1; then node "$@"; else "$ROOT/scripts/run-with-mise.sh" node "$@"; fi
}

# 1: the real repo.
run_node "$TOOL" --root "$ROOT" >"$tmp/out" 2>&1 || fail "1: the real repo has an unlisted, stale or unproven route"
echo "ok 1: every real route is listed and its admission proven"

# A minimal repo: one admitted runner, one nested selector, one CI shard runner and a listing script.
fixture() {
  rm -rf "$tmp/repo"
  mkdir -p "$tmp/repo/scripts/data" "$tmp/repo/.github/workflows"
  cat >"$tmp/repo/package.json" <<'EOF'
{ "scripts": { "test": "sh scripts/suite.sh", "test:manifest": "yarn vitest list --filesOnly", "test:ci:a": "node scripts/shard.mjs a" } }
EOF
  printf '#!/bin/sh\npython3 -B scripts/verification-supervisor.py heavy true\n[ -z "$1" ] || exec yarn vitest run "$@"\nsh scripts/tier.sh\n' >"$tmp/repo/scripts/suite.sh"
  printf '#!/bin/sh\nexec yarn vitest run "$@"\n' >"$tmp/repo/scripts/tier.sh"
  printf "const args = ['vitest', 'run', ...files];\n" >"$tmp/repo/scripts/shard.mjs"
  printf 'jobs:\n  a:\n    steps:\n      - run: yarn test:ci:a\n' >"$tmp/repo/.github/workflows/ci.yml"
  cat >"$tmp/repo/scripts/data/verification-routes.json" <<'EOF'
{ "routes": [
  { "route": "package.json#test:manifest", "admission": "listing", "reason": "prints the test files and runs none" },
  { "route": "scripts/suite.sh", "admission": "scheduler", "reason": "one scheduler job for the whole suite" },
  { "route": "scripts/tier.sh", "admission": "nested", "via": "scripts/suite.sh", "reason": "selects files for suite.sh, which is one scheduler job" },
  { "route": "scripts/shard.mjs", "admission": "ci-only", "reason": "one shard of the suite on a CI runner only" }
] }
EOF
}
manifest_edit() { # <python expression on routes list r>
  python3 - "$tmp/repo/scripts/data/verification-routes.json" "$1" <<'PY'
import json, sys
p, expr = sys.argv[1], sys.argv[2]
m = json.load(open(p)); r = m['routes']; exec(expr); json.dump(m, open(p, 'w'))
PY
}
expect_fail() { # <n> <what> <pattern>
  if run_node "$TOOL" --root "$tmp/repo" >"$tmp/out" 2>&1; then fail "$1: $2 passed"; fi
  grep -q -- "$3" "$tmp/out" || fail "$1: $2 failed without naming it ($3)"
  echo "ok $1: $2 fails"
}

fixture
run_node "$TOOL" --root "$tmp/repo" >"$tmp/out" 2>&1 || fail "2: the well-formed fixture failed"
echo "ok 2: a well-formed fixture passes"

fixture
printf '#!/bin/sh\nyarn vitest run tests\n' >"$tmp/repo/scripts/new-runner.sh"
expect_fail 3 "an unlisted route" "scripts/new-runner.sh: starts Vitest or a browser but is not in"

fixture
printf "const browser = await chromium.launch();\n" >"$tmp/repo/scripts/capture.cjs"
expect_fail 4 "an unlisted browser script" "scripts/capture.cjs: starts Vitest or a browser but is not in"

fixture
rm "$tmp/repo/scripts/shard.mjs"
expect_fail 5 "a stale entry" "scripts/shard.mjs: listed in"

fixture
printf '#!/bin/sh\n# verification-supervisor.py heavy -- only a comment now\n[ -z "$1" ] || exec yarn vitest run "$@"\nsh scripts/tier.sh\n' >"$tmp/repo/scripts/suite.sh"
expect_fail 6 "an admission claimed only in a comment" 'admission "scheduler" needs a scheduler job'

fixture
manifest_edit "r[1]['admission'] = 'trusted'"
expect_fail 7 "an admission outside the closed set" 'admission "trusted" is not one of'

fixture
manifest_edit "r[1]['admission'] = 'focused'"
expect_fail 8 "a nested route under an unadmitted one" 'nested via scripts/suite.sh, which is "focused"'

fixture
printf '#!/bin/sh\npython3 -B scripts/verification-supervisor.py heavy true\n[ -z "$1" ] || exec yarn vitest run "$@"\nsh scripts/other.sh\n' >"$tmp/repo/scripts/suite.sh"
expect_fail 9 "a nested route its parent no longer runs" "but scripts/suite.sh does not run tier.sh"

fixture
rm "$tmp/repo/.github/workflows/ci.yml"
expect_fail 10 "a ci-only route no workflow runs" 'admission "ci-only" needs a .github/workflows file'

fixture
manifest_edit "r[0]['reason'] = 'short'"
expect_fail 11 "a route without a reason" "needs a reason"

# 12: run-with-capacity-slot.sh runs its command as a heavy scheduler job and passes its exit code; inside a job that is
# already admitted it asks for nothing.
mkdir -p "$tmp/bin"
cat >"$tmp/bin/python3" <<'EOF'
#!/bin/sh
printf '%s %s\n' "${2##*/}" "$3" >>"$ADMISSION_LOG"
shift 3
exec "$@"
EOF
chmod +x "$tmp/bin/python3"
slot_run() {
  : >"$tmp/admissions"
  rc=0
  env -u CI "$@" PATH="$tmp/bin:$PATH" ADMISSION_LOG="$tmp/admissions" HOST_VERIFICATION_LEASE_ROOT="$tmp/scope/root" \
    sh "$ROOT/scripts/run-with-capacity-slot.sh" probe -- sh -c 'exit 7' >"$tmp/out" 2>&1 || rc=$?
}
slot_run -u VERIFICATION_PARENT_TICKET
[ "$rc" -eq 7 ] || fail "12: the command's exit code was not passed on (exit $rc)"
[ "$(cat "$tmp/admissions")" = 'verification-supervisor.py heavy' ] || fail "12: not one heavy job: $(cat "$tmp/admissions")"
slot_run VERIFICATION_PARENT_TICKET=1
[ "$rc" -eq 7 ] && [ ! -s "$tmp/admissions" ] || fail "12: a nested run asked for a second admission (exit $rc)"
if find "$tmp/scope" -name owner 2>/dev/null | grep -q .; then fail "12: a run record was left behind"; fi
echo "ok 12: run-with-capacity-slot.sh is one heavy scheduler job, and none inside another"

echo "all verification-route scenarios passed"
