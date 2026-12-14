#!/bin/sh
# Run build plus durable tests and persist PR-verification evidence.
#
# #1166: the status file doubles as a reusable CAPABILITY PROOF. When the run
# passes on a clean worktree whose HEAD did not move while it ran, it records
# `capabilities=build,test:full`; scripts/read-verification-proof.sh lets the
# pre-push gate accept that proof instead of re-running a weaker subset of the
# same verification for the identical commit.
#
# Time semantics (#1166): VERIFY_PR_MAX_SECONDS (480s) is a latency SLO, not a
# correctness gate. The scheduler deliberately permits concurrency that can
# push a healthy full verification past it, and a scheduling decision must
# never turn a correct result into a failure -- so exceeding it records
# `slo_exceeded=1` and warns. Only VERIFY_PR_HARD_MAX_SECONDS (a runaway
# ceiling, default 1800s -- ~3x the slowest three-way-contended full suite
# measured in #1133) still fails the run, as `failure_kind=runaway`, and it is
# judged on run time: queue time recorded by the lease library is excluded.

set -eu

script_dir="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(git -C "$script_dir" rev-parse --show-toplevel)"
# shellcheck source=./host-verification-lease.sh
. "$repo_root/scripts/host-verification-lease.sh"
artifact_dir="${VERIFY_PR_ARTIFACT_DIR:-$repo_root/.verification}"
status="$artifact_dir/pr-verification.status"
status_tmp="$status.tmp.$$"
max_seconds="${VERIFY_PR_MAX_SECONDS:-480}"
hard_max_seconds="${VERIFY_PR_HARD_MAX_SECONDS:-1800}"
head_sha="$(git -C "$repo_root" rev-parse HEAD)"
worktree_porcelain() {
  git -C "$repo_root" status --porcelain=v1 --untracked-files=all
}
worktree_state() {
  worktree_porcelain | cksum | awk '{print $1 "-" $2}'
}

# #1166: PR verification is publication work -- it runs in the foreground
# capacity lane and holds the publication mutex (see host-verification-
# lease.sh "Capacity lanes" and run-durable-test-suite.sh).
export HVL_CAPACITY_LANE=foreground

mkdir -p "$artifact_dir"
started_at="$(date +%s)"
HVL_WAIT_LOG_FILE="$artifact_dir/pr-verification.waits.$$"
export HVL_WAIT_LOG_FILE
: > "$HVL_WAIT_LOG_FILE"
initial_worktree_state="$(worktree_state)"
initially_clean=0
[ -n "$(worktree_porcelain)" ] || initially_clean=1
exit_code=0
failure_kind=none

# Check composable clean-HEAD proofs (build.status / full-suite.status) before
# running cold foreground work. When an agent already ran `yarn build` and
# `yarn test:durable` on this clean HEAD, verify:pr reuses them instead of
# holding the single foreground slot for another 6-10 minutes.
need_build=1
need_test=1
if [ -z "${CI:-}" ] && [ "${VERIFY_REUSE_PROOF:-1}" != 0 ] && [ "$initially_clean" -eq 1 ]; then
  if VERIFY_PR_ARTIFACT_DIR="$artifact_dir" sh "$repo_root/scripts/read-verification-proof.sh" --composable-only build > /dev/null 2>&1; then
    need_build=0
    echo "PR verification: reusing clean-HEAD build proof for $head_sha."
  fi
  if VERIFY_PR_ARTIFACT_DIR="$artifact_dir" sh "$repo_root/scripts/read-verification-proof.sh" --composable-only test:full > /dev/null 2>&1; then
    need_test=0
    echo "PR verification: reusing clean-HEAD full-suite durable proof for $head_sha."
  fi
fi

# Hold the publication mutex once across any cold build + durable suite phases
# so another waiter cannot barge in between them (domain-keyed reentrancy in
# hvl_acquire makes nested acquisitions by child runners a no-op).
if [ "$need_build" -eq 1 ] || [ "$need_test" -eq 1 ]; then
  hvl_acquire "verify-pr"
  trap hvl_release EXIT
  trap 'hvl_cancel_and_release INT 130' INT
  trap 'hvl_cancel_and_release TERM 143' TERM
fi

if [ "$need_build" -eq 1 ]; then
  if sh "$repo_root/scripts/run-under-host-lease.sh" "verify-pr build" -- yarn build; then :; else exit_code=$?; failure_kind=build; fi
fi
if [ "$exit_code" -eq 0 ] && [ "$need_test" -eq 1 ]; then
  if yarn test:durable; then :; else exit_code=$?; failure_kind=test; fi
fi
if [ "$exit_code" -eq 0 ] && [ "$need_test" -eq 1 ]; then
  if yarn test:durable:status; then :; else exit_code=$?; failure_kind=test; fi
fi

finished_at="$(date +%s)"
elapsed_seconds=$(( ${finished_at:-$started_at} - started_at ))
waited_seconds="$(awk '{ total += $1 } END { print total + 0 }' "$HVL_WAIT_LOG_FILE" 2>/dev/null || echo 0)"
rm -f "$HVL_WAIT_LOG_FILE"
run_seconds=$(( elapsed_seconds - waited_seconds ))
[ "$run_seconds" -ge 0 ] || run_seconds=0
slo_exceeded=0
if [ "$elapsed_seconds" -gt "$max_seconds" ]; then
  slo_exceeded=1
fi
if [ "$exit_code" -eq 0 ] && [ "$run_seconds" -gt "$hard_max_seconds" ]; then
  echo "PR verification exceeded the ${hard_max_seconds}s runaway ceiling (${run_seconds}s running, ${waited_seconds}s queued)." >&2
  exit_code=1
  failure_kind=runaway
fi

# A proof is granted only for exactly what was verified: a passing run, a
# worktree that was clean before AND after (so HEAD alone pins every input),
# and a HEAD that did not move underneath it.
capabilities=''
if [ "$exit_code" -eq 0 ] && [ "$initially_clean" -eq 1 ] \
  && [ -z "$(worktree_porcelain)" ] \
  && [ "$(git -C "$repo_root" rev-parse HEAD)" = "$head_sha" ]; then
  capabilities='build,test:full'
fi

{
  printf 'proof_format=1\n'
  printf 'worktree=%s\n' "$repo_root"
  printf 'head=%s\n' "$head_sha"
  printf 'worktree_state=%s\n' "$initial_worktree_state"
  printf 'elapsed_seconds=%s\n' "$elapsed_seconds"
  printf 'waited_seconds=%s\n' "$waited_seconds"
  printf 'run_seconds=%s\n' "$run_seconds"
  printf 'max_seconds=%s\n' "$max_seconds"
  printf 'hard_max_seconds=%s\n' "$hard_max_seconds"
  printf 'slo_exceeded=%s\n' "$slo_exceeded"
  printf 'exit_code=%s\n' "$exit_code"
  printf 'failure_kind=%s\n' "$failure_kind"
  printf 'capabilities=%s\n' "$capabilities"
} > "$status_tmp"
mv "$status_tmp" "$status"

if [ "$exit_code" -ne 0 ]; then exit "$exit_code"; fi
if [ "$slo_exceeded" -eq 1 ]; then
  echo "WARNING: PR verification passed but took ${elapsed_seconds}s, over the ${max_seconds}s latency SLO -- host contention, not a correctness failure (see yarn verify:local:status)." >&2
fi
printf 'PR verification passed in %ss.\n' "$elapsed_seconds"
