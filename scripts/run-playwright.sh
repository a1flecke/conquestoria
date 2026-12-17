#!/bin/sh
# yarn test:web-smoke* (#2117): `playwright test` as a registered run (scripts/host-verification-lease.sh, "Run
# markers"). Browsers carry the run's marker in their environment, so whatever Playwright leaves running -- a browser
# whose runner was interrupted, a dev server it started -- is stopped by pid when this run ends, and if this wrapper
# itself is killed outright, `yarn verify:local:status` reports them as orphans. An orphaned headless Firefox once
# ran for 10 days at about one core (#2085). It runs holding a capacity slot of the host lease.
#
# Usage: run-playwright.sh [playwright test arguments...]
# Exit code: Playwright's; 130/143 when this wrapper is interrupted.

set -eu

script_dir="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=./host-verification-lease.sh
. "$script_dir/host-verification-lease.sh"

kind=browser
# Discovery loads specs but starts neither Chromium nor the Vite server.
if [ "${1:-}" = --list ]; then
  case "$#:${2:-}" in
    1:|2:--shard=1/2|2:--shard=2/2) kind=focused ;;
  esac
fi
# Browsers are heavyweight: wait for a capacity slot like any test suite (#2085; none on CI).
if [ "$kind" = browser ]; then
  hvl_acquire_budget_slot playwright
  trap hvl_release_budget_slot EXIT
fi

interrupted=0
set -- playwright test "$@"
if [ -z "${CI:-}${VERIFICATION_PARENT_TICKET:-}" ]; then
  set -- python3 -B "$script_dir/verification-supervisor.py" "$kind" "$@"
fi
run_marker_begin playwright
"$@" &
job=$!
run_marker_detach
trap 'interrupted=130; kill -INT "$job" 2>/dev/null || true' INT
trap 'interrupted=143; kill -TERM "$job" 2>/dev/null || true' TERM

set +e
status=0
# A trapped signal ends `wait` early; keep waiting until Playwright itself has exited.
while :; do
  wait "$job"
  status=$?
  kill -0 "$job" 2>/dev/null || break
done
set -e

run_marker_end
[ "$interrupted" -eq 0 ] || exit "$interrupted"
exit "$status"
