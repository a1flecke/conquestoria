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
[ -z "${VERIFICATION_HISTORY_HEAD:-}" ] || exit 1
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
hook_command='bash tests/hooks/run.sh'
if [ -z "${VERIFICATION_PARENT_TICKET:-}" ]; then
  hook_command="$hook_command --local-shards"
fi
grep -Fxq "$hook_command" "$log" || {
  echo 'full test suite did not run hook smoke tests after Vitest' >&2
  exit 1
}

# #2110: the regular (push-gate) selection runs the hook suite only when scripts/hook-tests-required.sh says the
# change set needs it. A fake node answers for scripts/verification-impact.mjs.
cat > "$fake_bin/node" <<'EOF'
#!/bin/sh
if [ "$1" = scripts/edit-check.mjs ] && [ "$2" = --publication-list ]; then
  echo tests/core/related.test.ts
  exit "${SELECTOR_EXIT:-0}"
fi
if [ "$FAKE_IMPACT" = hooks ]; then echo '{ "evidence": [ { "id": "hooks" } ] }'; else echo '{ "evidence": [ { "id": "build" } ] }'; fi
EOF
chmod +x "$fake_bin/node"
: > "$log"
(cd "$ROOT" && PATH="$fake_bin:$PATH" TEST_LOG="$log" FAKE_IMPACT=hooks sh scripts/run-test-suite.sh regular) >/dev/null
grep -Fxq "$hook_command" "$log" || { echo 'regular suite skipped the hook suite although the change set requires it' >&2; exit 1; }
: > "$log"
out="$(cd "$ROOT" && PATH="$fake_bin:$PATH" TEST_LOG="$log" FAKE_IMPACT=other sh scripts/run-test-suite.sh regular)"
if grep -Fq 'tests/hooks/run.sh' "$log"; then echo 'regular suite ran the hook suite although the change set does not require it' >&2; exit 1; fi
printf '%s\n' "$out" | grep -q 'Hook tests skipped' || { echo 'regular suite did not say it skipped the hook suite' >&2; exit 1; }

# A failed selector may have already printed a path. Never run a partial list.
regular="$(cat "$log")"
for rc in 2 0; do
  : > "$log"
  (cd "$ROOT" && PATH="$fake_bin:$PATH" TEST_LOG="$log" FAKE_IMPACT=other CONQUESTORIA_PUBLICATION=1 \
    SELECTOR_EXIT="$rc" sh scripts/run-test-suite.sh regular) >/dev/null
  expected="$regular"
  if [ "$rc" = 0 ]; then expected='yarn vitest run tests/core/related.test.ts'; fi
  [ "$(cat "$log")" = "$expected" ] || { echo "wrong publication selection for exit $rc" >&2; cat "$log" >&2; exit 1; }
done
