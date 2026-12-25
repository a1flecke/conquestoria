#!/usr/bin/env sh
# scripts/hook-tests-required.sh (#2110): the local push gate runs the hook suite only when the verification-impact
# contract requires it, and fails safe (runs it) whenever it cannot tell. A fake `node` stands in for
# scripts/verification-impact.mjs so each answer is exact.
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
unset VERIFY_HOOK_TESTS || true
mkdir -p "$tmp/bin"
cat > "$tmp/bin/node" <<'NODE'
#!/bin/sh
case "$FAKE_IMPACT" in
  fail) exit 3 ;;
  garbage) echo 'not json' ;;
  hooks) printf '{\n  "evidence": [\n    {\n      "id": "hooks",\n      "commands": []\n    }\n  ]\n}\n' ;;
  other) printf '{\n  "evidence": [\n    {\n      "id": "build",\n      "commands": []\n    }\n  ]\n}\n' ;;
esac
NODE
chmod +x "$tmp/bin/node"

decide() {
  status=0
  PATH="$tmp/bin:$PATH" FAKE_IMPACT="$1" sh "$ROOT/scripts/hook-tests-required.sh" || status=$?
  echo "$status"
}

[ "$(decide hooks)" = 0 ] || { echo "1: a change set that requires the hook suite must run it"; exit 1; }
echo "ok 1: required -> run"
[ "$(decide other)" = 1 ] || { echo "2: a change set that does not require the hook suite must skip it"; exit 1; }
echo "ok 2: not required -> skip"
[ "$(decide fail)" = 0 ] || { echo "3: a failing impact check must fail safe and run the hook suite"; exit 1; }
[ "$(decide garbage)" = 0 ] || { echo "3: unreadable impact output must fail safe and run the hook suite"; exit 1; }
echo "ok 3: undecidable -> run"
status=0
VERIFY_HOOK_TESTS=always PATH="$tmp/bin:$PATH" FAKE_IMPACT=other sh "$ROOT/scripts/hook-tests-required.sh" || status=$?
[ "$status" = 0 ] || { echo "4: VERIFY_HOOK_TESTS=always must force the hook suite"; exit 1; }
echo "ok 4: VERIFY_HOOK_TESTS=always forces it"

# 5. The real contract: the hooks rule names scripts/** and .githooks/**, whose test suite the hook suite is.
for path in scripts/hook-tests-required.sh .githooks/pre-push tests/hooks/run.sh .claude/hooks/x.sh; do
  out="$(cd "$ROOT" && node scripts/verification-impact.mjs --json --changed "M:$path")"
  case "$out" in *'"id": "hooks"'*) ;; *) echo "5: verify:impact must require the hook suite for $path"; exit 1 ;; esac
done
out="$(cd "$ROOT" && node scripts/verification-impact.mjs --json --changed M:src/engine/turn/turn-manager.ts)"
case "$out" in *'"id": "hooks"'*) echo "5: a src-only change must not require the hook suite"; exit 1 ;; esac
echo "ok 5: the impact contract requires the hook suite exactly for hook, script and git-hook changes"
echo "ALL PASS"
