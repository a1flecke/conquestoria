#!/usr/bin/env bash
# Failure-classification contract for run-test-suite.sh's `full` mode (#892).
# Confirms Vitest pool/runner-infrastructure failures are distinguished from
# real product-test assertion failures, using both synthetic log fixtures
# and one real Vitest run to keep the fixtures honest.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
. "$ROOT/tests/hooks/lib/hermetic-env.sh"
hook_test_fixture_scheduler
RUNNER="$ROOT/scripts/run-test-suite.sh"

[ -x "$RUNNER" ] || {
  echo "run-test-suite.sh is missing or not executable" >&2
  exit 1
}

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
unset CI HVL_CAPACITY_LANE HOST_VERIFICATION_FOREGROUND_BUDGET HOST_VERIFICATION_BACKGROUND_BUDGET HOST_VERIFICATION_LEASE_BUDGET || true
export HOST_VERIFICATION_LEASE_ROOT="$tmpdir/lease/push-verification-lease"
fake_bin="$tmpdir/bin"
mkdir -p "$fake_bin"

# --- fixture-driven classification: synthetic yarn output ---------------

run_with_fixture() {
  # run_with_fixture <fixture-file> <vitest-exit-code>
  fixture="$1"
  vitest_exit="$2"
  kind_file="$tmpdir/kind"
  rm -f "$kind_file"

  cat > "$fake_bin/yarn" <<EOF
#!/bin/sh
cat "$fixture"
exit $vitest_exit
EOF
  chmod +x "$fake_bin/yarn"

  set +e
  (
    cd "$ROOT"
    PATH="$fake_bin:$PATH" DURABLE_FAILURE_KIND_FILE="$kind_file" \
      sh "$RUNNER" full
  ) >/dev/null 2>&1
  fixture_status=$?
  set -e
  [ -f "$kind_file" ] && cat "$kind_file" || echo 'none'
}

# A. genuine assertion failure -> product-test
cat > "$tmpdir/assertion-failure.log" <<'EOF'
 RUN  v4.1.9 /repo

 ❯ tests/tmp-scratch/fake-failure.test.ts (1 test | 1 failed) 8ms
     × fails on purpose 6ms

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  tests/tmp-scratch/fake-failure.test.ts > scratch > fails on purpose
AssertionError: expected 1 to be 2 // Object.is equality

 Test Files  1 failed (1)
      Tests  1 failed (1)
EOF
kind="$(run_with_fixture "$tmpdir/assertion-failure.log" 1)"
[ "$kind" = 'product-test' ] || {
  echo "expected product-test for a genuine assertion failure, got: $kind" >&2
  exit 1
}

# B. pool startup failure ("Timeout waiting for worker to respond") -> runner-infrastructure
cat > "$tmpdir/pool-timeout.log" <<'EOF'
 RUN  v4.1.9 /repo

Error: [vitest-pool-runner]: Timeout waiting for worker to respond
    at Runner.withTimeout (file:///repo/node_modules/vitest/dist/chunks/cli-api.js:3041:1)
    at Runner.waitForStart (file:///repo/node_modules/vitest/dist/chunks/cli-api.js:3027:1)
EOF
kind="$(run_with_fixture "$tmpdir/pool-timeout.log" 1)"
[ "$kind" = 'runner-infrastructure' ] || {
  echo "expected runner-infrastructure for a pool-startup timeout, got: $kind" >&2
  exit 1
}

# C. worker exited unexpectedly -> runner-infrastructure
cat > "$tmpdir/worker-exit.log" <<'EOF'
 RUN  v4.1.9 /repo

Error: Worker exited unexpectedly
    at ChildProcess.emitUnexpectedExit (file:///repo/node_modules/vitest/dist/chunks/cli-api.js:3023:1)
EOF
kind="$(run_with_fixture "$tmpdir/worker-exit.log" 1)"
[ "$kind" = 'runner-infrastructure' ] || {
  echo "expected runner-infrastructure for an unexpected worker exit, got: $kind" >&2
  exit 1
}

# D. Node OOM crash -> runner-infrastructure
cat > "$tmpdir/oom.log" <<'EOF'

<--- Last few GCs --->

FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory
EOF
kind="$(run_with_fixture "$tmpdir/oom.log" 1)"
[ "$kind" = 'runner-infrastructure' ] || {
  echo "expected runner-infrastructure for a Node OOM crash, got: $kind" >&2
  exit 1
}

# E. mixed output: a real product failure alongside a pool error -> product-test wins
cat > "$tmpdir/mixed.log" <<'EOF'
 RUN  v4.1.9 /repo

 ❯ tests/tmp-scratch/fake-failure.test.ts (1 test | 1 failed) 8ms
     × fails on purpose 6ms

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  tests/tmp-scratch/fake-failure.test.ts > scratch > fails on purpose
AssertionError: expected 1 to be 2 // Object.is equality

Error: [vitest-pool-runner]: Timeout waiting for worker to respond

 Test Files  1 failed (1)
      Tests  1 failed (1)
EOF
kind="$(run_with_fixture "$tmpdir/mixed.log" 1)"
[ "$kind" = 'product-test' ] || {
  echo "expected product-test to take precedence when a real failure and a pool error both appear, got: $kind" >&2
  exit 1
}

# F. unrecognized non-zero exit with no known marker -> falls back to product-test,
#    never silently to a passing/no-op classification.
cat > "$tmpdir/unknown.log" <<'EOF'
some unrelated tool crash with no recognizable Vitest shape at all
EOF
kind="$(run_with_fixture "$tmpdir/unknown.log" 1)"
[ "$kind" = 'product-test' ] || {
  echo "expected the safe product-test default for an unrecognized failure, got: $kind" >&2
  exit 1
}

# G. success is never classified at all (no failure_kind file content).
cat > "$tmpdir/passing.log" <<'EOF'
 Test Files  3 passed (3)
      Tests  10 passed (10)
EOF
# A passing yarn vitest run still needs tests/hooks/run.sh to succeed for
# run-test-suite.sh's `full` mode to exit 0; fake that too.
cat > "$fake_bin/bash" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$fake_bin/bash"
kind_file="$tmpdir/kind-pass"
rm -f "$kind_file"
cat > "$fake_bin/yarn" <<EOF
#!/bin/sh
cat "$tmpdir/passing.log"
exit 0
EOF
chmod +x "$fake_bin/yarn"
(
  cd "$ROOT"
  PATH="$fake_bin:$PATH" DURABLE_FAILURE_KIND_FILE="$kind_file" \
    sh "$RUNNER" full
) >/dev/null 2>&1
pass_status=$?
[ "$pass_status" -eq 0 ] || {
  echo "a passing fixture unexpectedly failed run-test-suite.sh full" >&2
  exit 1
}
[ ! -s "$kind_file" ] || {
  echo "a passing run should never write a failure_kind" >&2
  exit 1
}

# H. runner-infrastructure marker present only on stderr -> still classified
#    runner-infrastructure, not the unrecognized-shape product-test default
#    (#1133: run-test-suite.sh previously piped stdout only into `tee`, so a
#    marker Vitest emits on stderr never reached the classifier at all).
cat > "$tmpdir/pool-timeout-stderr.log" <<'EOF'
Error: [vitest-pool-runner]: Timeout waiting for worker to respond
    at Runner.withTimeout (file:///repo/node_modules/vitest/dist/chunks/cli-api.js:3041:1)
    at Runner.waitForStart (file:///repo/node_modules/vitest/dist/chunks/cli-api.js:3027:1)
EOF
run_with_stderr_fixture() {
  fixture="$1"
  vitest_exit="$2"
  kind_file="$tmpdir/kind-stderr"
  rm -f "$kind_file"
  cat > "$fake_bin/yarn" <<EOF
#!/bin/sh
cat "$fixture" >&2
exit $vitest_exit
EOF
  chmod +x "$fake_bin/yarn"
  set +e
  (
    cd "$ROOT"
    PATH="$fake_bin:$PATH" DURABLE_FAILURE_KIND_FILE="$kind_file" \
      sh "$RUNNER" full
  ) >/dev/null 2>&1
  set -e
  [ -f "$kind_file" ] && cat "$kind_file" || echo 'none'
}
kind="$(run_with_stderr_fixture "$tmpdir/pool-timeout-stderr.log" 1)"
[ "$kind" = 'runner-infrastructure' ] || {
  echo "expected runner-infrastructure for a stderr-only pool-startup timeout (#1133), got: $kind" >&2
  exit 1
}

# --- admission timeouts (#2085): a phase the supervisor never admitted ---
#
# verification-supervisor.py exits 75 when it cannot admit a phase within its
# window and, when VERIFICATION_ADMISSION_REFUSED_FILE names a file, writes a
# marker there. That pair -- never a bare exit 75 or the message alone -- is
# `admission-timeout`: no test ran, so nothing failed. A fake python3 stands
# in for the supervisor (the real one would wait three minutes), refusing the
# phase named by FAKE_REFUSED_PHASE and running every other phase itself.
admission_bin="$tmpdir/admission-bin"
mkdir -p "$admission_bin"
cat > "$admission_bin/python3" <<'EOF'
#!/bin/sh
[ "$1" = -B ] || { echo "fake python3: unexpected call: $*" >&2; exit 97; }
case "$2" in */verification-supervisor.py) ;; *) echo "fake python3: unexpected script $2" >&2; exit 97 ;; esac
[ "$3" = heavy ] || { echo "fake python3: unexpected class $3" >&2; exit 97; }
shift 3
case "$1" in yarn) phase=vitest ;; bash) phase=hooks ;; *) phase=other ;; esac
if [ "$phase" = hooks ] && [ "$*" != 'bash tests/hooks/run.sh --local-shards' ]; then
  echo "unexpected supervised hook command: $*" >&2
  exit 97
fi
[ -z "${FAKE_SUITE_OWNER_LOG:-}" ] || printf '%s %s\n' "$phase" "${VERIFICATION_SUITE_OWNER:-unset}" >> "$FAKE_SUITE_OWNER_LOG"
if [ "$phase" = "${FAKE_REFUSED_PHASE:-}" ]; then
  if [ "${FAKE_REFUSAL_MARKER:-1}" = 1 ] && [ -n "${VERIFICATION_ADMISSION_REFUSED_FILE:-}" ]; then
    printf 'admission-expired\n' > "$VERIFICATION_ADMISSION_REFUSED_FILE"
  fi
  echo 'Host busy. Admission expired before starting verification.' >&2
  exit 75
fi
exec "$@"
EOF
chmod +x "$admission_bin/python3"
cat > "$admission_bin/yarn" <<EOF
#!/bin/sh
cat "$tmpdir/passing.log"
exit 0
EOF
chmod +x "$admission_bin/yarn"
cat > "$admission_bin/bash" <<'EOF'
#!/bin/sh
exit "${FAKE_HOOK_EXIT:-0}"
EOF
chmod +x "$admission_bin/bash"

run_supervised() {
  # run_supervised <refused-phase> <marker 1|0> <hook-exit>; prints "<kind> <exit> <said-no-test-failed>"
  kind_file="$tmpdir/kind-admission"
  output_file="$tmpdir/admission-output"
  rm -f "$kind_file"
  set +e
  (
    cd "$ROOT"
    env -u VERIFICATION_PARENT_TICKET PATH="$admission_bin:$PATH" DURABLE_FAILURE_KIND_FILE="$kind_file" \
      FAKE_REFUSED_PHASE="$1" FAKE_REFUSAL_MARKER="$2" FAKE_HOOK_EXIT="$3" sh "$RUNNER" full
  ) > "$output_file" 2>&1
  supervised_status=$?
  set -e
  said=no
  grep -Fq 'No test failed' "$output_file" && said=yes
  printf '%s %s %s\n' "$([ -s "$kind_file" ] && cat "$kind_file" || echo none)" "$supervised_status" "$said"
}

expect_supervised() {
  # expect_supervised <label> <expected "<kind> <exit> <said>"> <run_supervised args...>
  label="$1"
  expected="$2"
  shift 2
  actual="$(run_supervised "$@")"
  [ "$actual" = "$expected" ] || {
    echo "$label: expected '$expected', got '$actual'" >&2
    cat "$tmpdir/admission-output" >&2
    exit 1
  }
}

# I. the Vitest phase was never admitted -> admission-timeout, not product-test.
expect_supervised 'Vitest phase refused' 'admission-timeout 75 yes' vitest 1 0
# J. Vitest passed, then the hook phase was refused -> admission-timeout, not hook-test.
expect_supervised 'hook phase refused after Vitest passed' 'admission-timeout 75 yes' hooks 1 0
# K. a real hook failure is still hook-test.
expect_supervised 'real hook failure' 'hook-test 1 no' none 1 1
# L. a hook suite that itself exits 75, with no supervisor marker, is a hook failure.
expect_supervised 'bare hook exit 75' 'hook-test 1 no' none 1 75
# M. exit 75 plus the supervisor's message but no marker is not trusted either.
expect_supervised 'Vitest refusal message without marker' 'product-test 1 no' vitest 0 0
# N. the supervised path still passes when every phase is admitted.
expect_supervised 'both phases admitted' 'none 0 no' none 1 0

# O. #2163: both phases name the same suite runner, so the supervisor keeps the heavy slot
# between them; the runner sets it itself rather than inheriting one.
owner_log="$tmpdir/suite-owner.log"
rm -f "$owner_log"
(
  cd "$ROOT"
  env -u VERIFICATION_PARENT_TICKET -u VERIFICATION_SUITE_OWNER PATH="$admission_bin:$PATH" \
    DURABLE_FAILURE_KIND_FILE="$tmpdir/kind-owner" FAKE_SUITE_OWNER_LOG="$owner_log" sh "$RUNNER" full
) >/dev/null 2>&1
vitest_owner="$(sed -n 's/^vitest //p' "$owner_log")"
hooks_owner="$(sed -n 's/^hooks //p' "$owner_log")"
case "$vitest_owner" in ''|*[!0-9]*)
  echo "expected the Vitest phase to name its suite runner's pid, got '$vitest_owner'" >&2; exit 1 ;;
esac
[ "$hooks_owner" = "$vitest_owner" ] || {
  echo "expected the hook phase to name the same suite runner ($vitest_owner), got '$hooks_owner'" >&2; exit 1
}

# --- real Vitest run: keep the fixture text honest against the actually
#     installed Vitest version, not just a hand-written guess. -----------
#
# The fixture directory is suffixed with this script's own pid so two
# concurrent invocations of this test (e.g. two `yarn test` processes on
# one host, or two agents sharing a worktree -- both routine here, see
# #1133) never share the same on-disk path. An earlier, unsuffixed version
# ("classification-assertion-probe-892/") let one invocation's cleanup trap
# delete the fixture out from under another invocation's still-running
# `yarn vitest run`, producing "No test files found, exiting with code 1"
# for the victim -- observed directly while demonstrating #1133 MR5's host-
# resource-budget fix with 4 genuinely concurrent `yarn test` runs in one
# worktree. Unrelated to that budget mechanism (which coordinates Vitest
# worker-pool concurrency, not same-worktree file access) and pre-existing.

real_scratch_dir="$ROOT/tests/hooks/classification-assertion-probe-892-$$"
mkdir -p "$real_scratch_dir"
cat > "$real_scratch_dir/real-failure.test.ts" <<'EOF'
import { describe, it, expect } from 'vitest';
describe('classification fixture', () => {
  it('fails on purpose', () => {
    expect(1).toBe(2);
  });
});
EOF
cleanup_real() {
  rm -rf "$real_scratch_dir"
}
trap 'cleanup_real; rm -rf "$tmpdir"' EXIT

real_log="$tmpdir/real-vitest-output.log"
(
  cd "$ROOT"
  yarn vitest run "tests/hooks/classification-assertion-probe-892-$$/real-failure.test.ts"
) > "$real_log" 2>&1 || true
grep -Eq 'Failed Tests [0-9]+' "$real_log" || {
  echo "the installed Vitest no longer prints a 'Failed Tests N' banner for a real assertion failure -- update classify_vitest_log's product-test marker" >&2
  cat "$real_log" >&2
  exit 1
}

echo "all run-test-suite.sh classification scenarios passed"
