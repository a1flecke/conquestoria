#!/usr/bin/env sh
# Package test commands must forward focused filters to Vitest, then run hooks.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
unset CI HVL_CAPACITY_LANE HOST_VERIFICATION_FOREGROUND_BUDGET HOST_VERIFICATION_BACKGROUND_BUDGET HOST_VERIFICATION_LEASE_BUDGET || true
export HOST_VERIFICATION_LEASE_ROOT="$tmpdir/lease/push-verification-lease"

fake_bin="$tmpdir/bin"
log="$tmpdir/log"
mkdir -p "$fake_bin"

cat > "$fake_bin/yarn" <<'EOF'
#!/bin/sh
printf 'yarn %s\n' "$*" >> "$TEST_LOG"
EOF
cat > "$fake_bin/bash" <<'EOF'
#!/bin/sh
printf 'bash %s\n' "$*" >> "$TEST_LOG"
EOF
chmod +x "$fake_bin/yarn" "$fake_bin/bash"

PATH="$fake_bin:$PATH" TEST_LOG="$log" \
  sh "$ROOT/scripts/run-test-suite.sh" full --run tests/systems/city-system.test.ts

grep -Fxq 'yarn vitest run --run tests/systems/city-system.test.ts' "$log" || {
  echo 'focused filters were not forwarded to Vitest' >&2
  exit 1
}
grep -Fxq 'bash tests/hooks/run.sh' "$log" || {
  echo 'full test suite did not run hook smoke tests after Vitest' >&2
  exit 1
}

# #2110: the regular (push-gate) selection runs the hook suite only when scripts/hook-tests-required.sh says the
# change set needs it. A fake node answers for scripts/verification-impact.mjs.
cat > "$fake_bin/node" <<'EOF'
#!/bin/sh
if [ "$FAKE_IMPACT" = hooks ]; then echo '{ "evidence": [ { "id": "hooks" } ] }'; else echo '{ "evidence": [ { "id": "build" } ] }'; fi
EOF
chmod +x "$fake_bin/node"
: > "$log"
(cd "$ROOT" && PATH="$fake_bin:$PATH" TEST_LOG="$log" FAKE_IMPACT=hooks sh scripts/run-test-suite.sh regular) >/dev/null
grep -Fxq 'bash tests/hooks/run.sh' "$log" || { echo 'regular suite skipped the hook suite although the change set requires it' >&2; exit 1; }
: > "$log"
out="$(cd "$ROOT" && PATH="$fake_bin:$PATH" TEST_LOG="$log" FAKE_IMPACT=other sh scripts/run-test-suite.sh regular)"
if grep -Fq 'tests/hooks/run.sh' "$log"; then echo 'regular suite ran the hook suite although the change set does not require it' >&2; exit 1; fi
printf '%s\n' "$out" | grep -q 'Hook tests skipped' || { echo 'regular suite did not say it skipped the hook suite' >&2; exit 1; }
