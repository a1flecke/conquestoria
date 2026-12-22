#!/usr/bin/env bash
# Smoke test the durable PR verifier without running the real build or suite.

set -eu
# Pin the thresholds under test: a caller's own one-off override (e.g. a
# verify:pr run with a raised runaway ceiling, whose full suite runs this
# file) must not change what these scenarios assert.
unset VERIFY_PR_MAX_SECONDS VERIFY_PR_HARD_MAX_SECONDS || true
unset CI HOST_VERIFICATION_LEASE_DISABLE

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# verify-pr.sh records the git status of the repository it stands in and the reader compares it again, so both run in a
# repository of this test's own: in the live worktree, a hook test running beside this one adds and removes files.
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo"
mkdir -p "$repo/scripts" "$tmp/bin"
cp "$ROOT/scripts/verify-pr.sh" "$ROOT/scripts/read-pr-verification-result.sh" \
  "$ROOT/scripts/read-verification-proof.sh" "$ROOT/scripts/host-verification-lease.sh" "$repo/scripts/"
printf '.verification/\n' > "$repo/.gitignore"
git -C "$repo" init -q
git -C "$repo" add -A
git -C "$repo" -c user.name=t -c user.email=t@example.invalid commit -qm initial
VERIFY="$repo/scripts/verify-pr.sh"
STATUS="$repo/scripts/read-pr-verification-result.sh"
[ -x "$VERIFY" ] || {
  echo "verify-pr.sh is missing or not executable"
  exit 1
}
[ -x "$STATUS" ] || {
  echo "read-pr-verification-result.sh is missing or not executable"
  exit 1
}

cat > "$tmp/bin/yarn" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$VERIFY_PR_CALL_LOG"
if [ "$1" = build ] && [ -n "${FAIL_EARLY_BUILD:-}" ]; then
  [ -s "$HOST_VERIFICATION_LEASE_ROOT/active/owner" ] || exit 91
  [ -n "${CONQUESTORIA_RUN_ID:-}" ] || exit 92
  exit 17
fi
if [ "$1" = test:durable ]; then
  [ -s "$HOST_VERIFICATION_LEASE_ROOT/active/owner" ] || exit 93
fi
EOF
chmod +x "$tmp/bin/yarn"

cat > "$tmp/bin/date" <<'EOF'
#!/bin/sh
state="$VERIFY_PR_DATE_STATE"
count=0
[ -f "$state" ] && count="$(cat "$state")"
count=$((count + 1))
printf '%s' "$count" > "$state"
case "$count" in
  1) printf '%s\n' "${VERIFY_PR_START_SECONDS:-0}" ;;
  *) printf '%s\n' "${VERIFY_PR_END_SECONDS:-1}" ;;
esac
EOF
chmod +x "$tmp/bin/date"

# Isolate the durable publication lease from other worktrees.
lease_root="$tmp/host-lease-root"

# A build error must surface while another publication still holds the lease.
(
  export HOST_VERIFICATION_LEASE_ROOT="$lease_root"
  . "$ROOT/scripts/host-verification-lease.sh"
  hvl_acquire fixture
  trap hvl_release EXIT
  unset "HVL_LEASE_DEPTH_$(hvl_env_key "$lease_root")"
  PATH="$tmp/bin:$PATH" VERIFY_PR_CALL_LOG="$tmp/early.calls" FAIL_EARLY_BUILD=1 \
    VERIFY_PR_DATE_STATE="$tmp/early.clock" VERIFY_PR_ARTIFACT_DIR="$tmp/early" \
    sh "$VERIFY" > "$tmp/early.log" 2>&1 &
  verifier=$!
  for _ in {1..100}; do
    if ! kill -0 "$verifier" 2>/dev/null; then break; fi
    if grep -q 'Waiting for host verification slot' "$tmp/early.log"; then break; fi
    sleep 0.05
  done
  if kill -0 "$verifier" 2>/dev/null; then
    kill -TERM "$verifier" 2>/dev/null || true
    wait "$verifier" || true
    echo "Build waited behind the publication lease"
    cat "$tmp/early.log"
    exit 1
  fi
  rc=0
  wait "$verifier" || rc=$?
  [ "$rc" = 17 ] && [ "$(cat "$tmp/early.calls")" = build ] || exit 1
  grep -Fxq 'failure_kind=build' "$tmp/early/pr-verification.status"
)

call_log="$tmp/calls"
date_state="$tmp/date-state"
PATH="$tmp/bin:$PATH" \
  VERIFY_PR_CALL_LOG="$call_log" \
  VERIFY_PR_DATE_STATE="$date_state" \
  VERIFY_PR_ARTIFACT_DIR="$tmp/artifacts" \
  VERIFY_PR_START_SECONDS=0 \
  VERIFY_PR_END_SECONDS=479 \
  HOST_VERIFICATION_LEASE_ROOT="$lease_root" \
  sh "$VERIFY" > "$tmp/success.out"

printf '%s\n' build test:durable test:durable:status > "$tmp/expected-calls"
cmp "$tmp/expected-calls" "$call_log" || {
  echo "verify-pr.sh did not run build, durable suite, then status in order"
  exit 1
}
grep -Fq 'PR verification passed in 479s' "$tmp/success.out" || {
  echo "verify-pr.sh did not report its elapsed time"
  exit 1
}
VERIFY_PR_ARTIFACT_DIR="$tmp/artifacts" sh "$STATUS" > "$tmp/status.out"
grep -Fq 'PR verification passed for' "$tmp/status.out" || {
  echo "PR verification status reader did not accept the fresh result"
  exit 1
}

: > "$call_log"
: > "$date_state"
set +e
PATH="$tmp/bin:$PATH" \
  VERIFY_PR_CALL_LOG="$call_log" \
  VERIFY_PR_DATE_STATE="$date_state" \
  VERIFY_PR_ARTIFACT_DIR="$tmp/artifacts" \
  VERIFY_PR_START_SECONDS=0 \
  VERIFY_PR_END_SECONDS=481 \
  HOST_VERIFICATION_LEASE_ROOT="$lease_root" \
  sh "$VERIFY" > "$tmp/slow.out" 2>&1
slow_status=$?
set -e
# #1166: 480s is a latency SLO, not a correctness gate -- contention the
# scheduler deliberately permits must never turn a healthy run into a failure.
[ "$slow_status" -eq 0 ] || {
  echo "verify-pr.sh failed a passing suite solely for exceeding the 480s SLO"
  cat "$tmp/slow.out"
  exit 1
}
grep -Fq 'over the 480s latency SLO' "$tmp/slow.out" || {
  echo "verify-pr.sh did not warn about the SLO overrun"
  exit 1
}
grep -Fxq 'slo_exceeded=1' "$tmp/artifacts/pr-verification.status" || {
  echo "verify-pr.sh did not record slo_exceeded=1"
  exit 1
}
VERIFY_PR_ARTIFACT_DIR="$tmp/artifacts" sh "$STATUS" > "$tmp/slow-status.out" 2>&1 || {
  echo "PR verification status reader rejected a passing result that only exceeded the SLO"
  cat "$tmp/slow-status.out"
  exit 1
}
grep -Fq 'latency SLO' "$tmp/slow-status.out" || {
  echo "PR verification status reader did not surface the SLO warning"
  exit 1
}

# A runaway past the hard ceiling is still an infrastructure failure.
: > "$call_log"
: > "$date_state"
set +e
PATH="$tmp/bin:$PATH" \
  VERIFY_PR_CALL_LOG="$call_log" \
  VERIFY_PR_DATE_STATE="$date_state" \
  VERIFY_PR_ARTIFACT_DIR="$tmp/artifacts" \
  VERIFY_PR_START_SECONDS=0 \
  VERIFY_PR_END_SECONDS=1801 \
  HOST_VERIFICATION_LEASE_ROOT="$lease_root" \
  sh "$VERIFY" > "$tmp/runaway.out" 2>&1
runaway_status=$?
set -e
[ "$runaway_status" -ne 0 ] || {
  echo "verify-pr.sh accepted a run past the 1800s runaway ceiling"
  exit 1
}
grep -Fq 'exceeded the 1800s runaway ceiling' "$tmp/runaway.out" || {
  echo "verify-pr.sh did not explain the runaway failure"
  exit 1
}
grep -Fxq 'failure_kind=runaway' "$tmp/artifacts/pr-verification.status" || {
  echo "verify-pr.sh did not record failure_kind=runaway"
  exit 1
}
set +e
VERIFY_PR_ARTIFACT_DIR="$tmp/artifacts" sh "$STATUS" > /dev/null 2>&1
status_reader_exit=$?
set -e
[ "$status_reader_exit" -ne 0 ] || {
  echo "PR verification status reader accepted a runaway result"
  exit 1
}
