#!/bin/sh
# Run one heavyweight command as a `heavy` job of the local scheduler (scripts/verification-supervisor.py) and a
# registered run (its leftovers are stopped by pid when it ends, "Run markers" in scripts/host-verification-lease.sh).
# For a heavyweight entry point that is not a test suite of its own: the timing profile, the arena. On CI, and inside a
# job that is already admitted, the command runs directly.
#
# Usage: run-with-capacity-slot.sh <label> -- <command> [arguments...]
# Exit code: the command's; 130/143 when interrupted; 75 when never admitted.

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
