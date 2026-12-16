#!/bin/sh
# Run one command holding a capacity slot of the host verification lease (#2085, scripts/host-verification-lease.sh
# "Host resource budget"), as a registered run (its leftovers are stopped by pid when it ends, "Run markers"). For a
# heavyweight entry point that is not a test suite of its own: the timing profile, the arena. On CI, and with
# HOST_VERIFICATION_LEASE_DISABLE, no slot is taken. Unlike run-under-host-lease.sh it never takes the publication
# mutex, so it can run beside a push.
#
# Usage: run-with-capacity-slot.sh <label> -- <command> [arguments...]
# Exit code: the command's; 130/143 when interrupted; 2 when the lease cannot be used.

set -eu

usage() {
  echo 'Usage: run-with-capacity-slot.sh <label> -- <command> [arguments...]' >&2
  exit 2
}
label="${1:-}"
[ "$#" -ge 3 ] && [ "${2:-}" = '--' ] || usage
[ -n "$label" ] || usage
shift 2

script_dir="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=./host-verification-lease.sh
. "$script_dir/host-verification-lease.sh"

hvl_acquire_budget_slot "$label"
trap hvl_release_budget_slot EXIT
trap 'hvl_cancel_and_release INT 130' INT
trap 'hvl_cancel_and_release TERM 143' TERM
if [ -z "${CI:-}${VERIFICATION_PARENT_TICKET:-}" ]; then
  set -- python3 -B "$script_dir/verification-supervisor.py" heavy "$@"
fi
set +e
HVL_LABEL="$label" hvl_run_registering_job "$@"
run_status=$?
set -e
exit "$run_status"
