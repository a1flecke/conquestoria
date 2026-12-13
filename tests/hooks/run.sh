#!/usr/bin/env bash
# Run every *.test.sh under tests/hooks/ and aggregate results.
set -u
HOOKS_DIR="$(cd "$(dirname "$0")" && pwd)"
HOOK_TEST_LEASE_LIBRARY="$HOOKS_DIR/../../scripts/host-verification-lease.sh"
. "$HOOKS_DIR/lib/hermetic-env.sh"
fail=0
for t in "$HOOKS_DIR"/*.test.sh; do
  [ -f "$t" ] || continue
  hook_tmp="$(mktemp -d)"
  if (hook_test_hermetic_env "$hook_tmp"; bash "$t"); then
    echo "PASS $(basename "$t")"
  else
    echo "FAIL $(basename "$t")"
    fail=1
  fi
  rm -rf "$hook_tmp"
done
if ! yarn test:lint-src; then
  fail=1
fi
exit "$fail"
