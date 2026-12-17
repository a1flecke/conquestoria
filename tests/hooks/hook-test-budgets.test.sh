#!/usr/bin/env bash
# The hooks CI job stays inside its limit, and a test that grows says so in the PR that grows it.
#
# The job runs every hook test in sequence under a 10-minute timeout. On 2026-12-14 it crept from 7 to past 10 minutes
# and was cancelled on main and on unrelated branches with no failing test: one new test slept for two minutes on a
# misspelt fixture field, another sat out a 30-second `sleep` behind a deferred trap. Nothing measured a test's cost, so
# nothing failed until the whole job did, and then for everyone.
#
# tests/hooks/time-budgets.txt gives every hook test, and the job's fixed overhead, its expected seconds in CI.
#   1. every tests/hooks/*.test.sh has exactly one budget, every budget names a test, each is a positive integer;
#   2. the job is a matrix of shards split by these budgets (lib/hook-test-shards.sh), and each shard's budgets fit in
#      80% of the job's timeout-minutes (.github/workflows/deploy.yml), so a test that does not fit fails here,
#      deterministically, instead of on main as an intermittent cancellation;
#   3. run.sh reports each test's seconds and budget, and on CI fails a test that runs past twice its budget plus the
#      slack, so the budgets stay true; off CI it only reports;
#   4. run.sh fails a test that left a line in its record audit (hvl_audit_record);
#   5. HOOK_TEST_SHARD=<i>/<n> runs every test in exactly one shard.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BUDGETS="$ROOT/tests/hooks/time-budgets.txt"
WORKFLOW="$ROOT/.github/workflows/deploy.yml"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# --- 1. one positive budget per test, none for a test that does not exist -------------------------------------------
grep -vE '^(#|$)' "$BUDGETS" > "$tmp/entries"
bad="$(awk 'NF != 2 || $1 !~ /^[1-9][0-9]*$/' "$tmp/entries")"
[ -z "$bad" ] || fail "1: not '<positive seconds> <name>': $bad"
dupes="$(awk '{ print $2 }' "$tmp/entries" | LC_ALL=C sort | uniq -d)"
[ -z "$dupes" ] || fail "1: budgeted twice: $dupes"
awk '{ print $2 }' "$tmp/entries" | grep -vx job-overhead | LC_ALL=C sort > "$tmp/budgeted"
grep -qx 'job-overhead' <(awk '{ print $2 }' "$tmp/entries") || fail "1: no job-overhead budget"
(cd "$ROOT/tests/hooks" && ls -- *.test.sh) | LC_ALL=C sort > "$tmp/tests"
unbudgeted="$(comm -23 "$tmp/tests" "$tmp/budgeted" | tr '\n' ' ')"
[ -z "$unbudgeted" ] || fail "1: add a budget to tests/hooks/time-budgets.txt for: $unbudgeted(its seconds in the hooks job log)"
stale="$(comm -13 "$tmp/tests" "$tmp/budgeted" | tr '\n' ' ')"
[ -z "$stale" ] || fail "1: budgets for tests that do not exist: $stale"
echo "ok 1: every hook test has exactly one positive budget"

# --- 2. each shard's budgets fit in 80% of the job's limit ------------------------------------------------------------
# The hooks job is a matrix over `shard: [1, ..., n]`, each running HOOK_TEST_SHARD=<shard>/n; lib/hook-test-shards.sh
# splits the tests by budget. Each shard pays the whole job overhead.
hooks_job="$(awk '/^  [A-Za-z0-9_-]+:$/ { in_hooks = ($1 == "hooks:") } in_hooks' "$WORKFLOW")"
timeout_minutes="$(printf '%s\n' "$hooks_job" | awk '$1 == "timeout-minutes:" { print $2; exit }')"
case "$timeout_minutes" in ''|*[!0-9]*) fail "2: found no timeout-minutes for the hooks job in $WORKFLOW" ;; esac
shards="$(printf '%s\n' "$hooks_job" | sed -n 's/^ *shard: \[\(.*\)\]$/\1/p' | tr -d ' ')"
shard_count="$(printf '%s' "$shards" | awk -F, '{ print NF }')"
[ -n "$shards" ] && [ "$shards" = "$(awk -v n="$shard_count" 'BEGIN { for (i = 1; i <= n; i++) printf "%s%d", (i > 1 ? "," : ""), i }')" ] || fail "2: the hooks job's matrix must be 'shard: [1, ..., n]', found '$shards'"
printf '%s\n' "$hooks_job" | grep -Fq "HOOK_TEST_SHARD: \${{ matrix.shard }}/$shard_count" \
  || fail "2: the hooks job must run its tests with HOOK_TEST_SHARD: \${{ matrix.shard }}/$shard_count"
overhead="$(awk '$2 == "job-overhead" { print $1 }' "$tmp/entries")"
allowed=$(( timeout_minutes * 60 * 80 / 100 ))
. "$ROOT/tests/hooks/lib/hook-test-shards.sh"
# shellcheck disable=SC2046
hook_test_shards "$BUDGETS" "$shard_count" $(cat "$tmp/tests") > "$tmp/assignment"
shard=1
while [ "$shard" -le "$shard_count" ]; do
  total="$(awk -v s="$shard" 'NR == FNR { b[$2] = $1; next } $1 == s { t += b[$2] } END { print t + 0 }' "$tmp/entries" "$tmp/assignment")"
  total=$(( total + overhead ))
  [ "$total" -le "$allowed" ] || fail "2: shard $shard/$shard_count of the hooks job budgets ${total}s, more than 80% (${allowed}s) of its ${timeout_minutes}-minute limit.
  Make the test that grew cheaper (does it wait on a timer it did not mean to?), or add a shard to the job's matrix;
  raise the limit only for work the tests have to do, and say why in the PR. Largest budgets:
$(LC_ALL=C sort -rn "$tmp/entries" | head -n 8 | sed 's/^/    /')"
  echo "ok 2: shard $shard/$shard_count budgets ${total}s, inside 80% (${allowed}s) of the hooks job's ${timeout_minutes}-minute limit"
  shard=$(( shard + 1 ))
done

# --- 3 and 4. run.sh times each test, enforces budgets on CI, and fails a test with an audit line --------------------
iso="$tmp/iso"
mkdir -p "$iso/tests/hooks/lib" "$iso/scripts" "$tmp/bin"
cp "$ROOT/tests/hooks/run.sh" "$iso/tests/hooks/run.sh"
cp "$ROOT/tests/hooks/lib/hermetic-env.sh" "$iso/tests/hooks/lib/hermetic-env.sh"
cp "$ROOT/tests/hooks/lib/leftover-processes.sh" "$iso/tests/hooks/lib/leftover-processes.sh"
cp "$ROOT/tests/hooks/lib/hook-test-shards.sh" "$iso/tests/hooks/lib/hook-test-shards.sh"
cp "$ROOT/scripts/host-verification-lease.sh" "$iso/scripts/host-verification-lease.sh"
printf '#!/bin/sh\nexit 0\n' > "$tmp/bin/yarn"
chmod +x "$tmp/bin/yarn"
printf '#!/usr/bin/env bash\nexit 0\n' > "$iso/tests/hooks/quick.test.sh"
printf '#!/usr/bin/env bash\nsleep 3\n' > "$iso/tests/hooks/slow.test.sh"
printf '1 quick.test.sh\n1 slow.test.sh\n' > "$iso/tests/hooks/time-budgets.txt"

run_iso() { # run_iso <output file> [env arguments...]: prints run.sh's exit status
  out="$1"
  shift
  status=0
  mkdir -p "$tmp/runtmp"
  env "$@" PATH="$tmp/bin:$PATH" TMPDIR="$tmp/runtmp" HOOK_TEST_BUDGET_SLACK_SECONDS=0 \
    bash "$iso/tests/hooks/run.sh" > "$out" 2>&1 || status=$?
  echo "$status"
}

status="$(run_iso "$tmp/local.out" -u CI)"
[ "$status" -eq 0 ] || fail "3: off CI an over-budget test must only be reported, got exit $status: $(cat "$tmp/local.out")"
grep -Eq '^PASS quick\.test\.sh \([0-9]+s, budget 1s\)$' "$tmp/local.out" || fail "3: run.sh did not report a test's time and budget: $(cat "$tmp/local.out")"
status="$(run_iso "$tmp/ci.out" CI=true)"
[ "$status" -ne 0 ] || fail "3: on CI a test over twice its budget plus the slack passed: $(cat "$tmp/ci.out")"
grep -q '^slow.test.sh: took [0-9]*s, more than twice its 1s budget plus 0s' "$tmp/ci.out" || fail "3: run.sh did not name the over-budget test: $(cat "$tmp/ci.out")"
grep -q '^PASS quick.test.sh' "$tmp/ci.out" || fail "3: the test within its budget failed too: $(cat "$tmp/ci.out")"
echo "ok 3: run.sh reports each test's time, and on CI fails one past twice its budget plus the slack"

rm "$iso/tests/hooks/slow.test.sh"
printf '#!/usr/bin/env bash\nprintf "mutex: field(s) no writer produces: host\\n" >> "$HVL_RECORD_AUDIT_FILE"\n' > "$iso/tests/hooks/audited.test.sh"
status="$(run_iso "$tmp/audit.out" -u CI)"
[ "$status" -ne 0 ] || fail "4: a test that left an audit line passed: $(cat "$tmp/audit.out")"
grep -q '^audited.test.sh: the lease library judged a record' "$tmp/audit.out" || fail "4: run.sh did not name the audited test: $(cat "$tmp/audit.out")"
grep -q 'no writer produces: host' "$tmp/audit.out" || fail "4: run.sh did not show the audit line: $(cat "$tmp/audit.out")"
grep -q '^FAIL audited.test.sh' "$tmp/audit.out" || fail "4: the audited test was not marked FAIL: $(cat "$tmp/audit.out")"
[ -z "$(ls -A "$tmp/runtmp")" ] || fail "4: run.sh left a test's TMPDIR or audit file behind: $(ls -A "$tmp/runtmp")"
echo "ok 4: run.sh fails a test whose lease records were audited"

# --- 5. the shards partition the tests ------------------------------------------------------------------------------
rm -f "$iso/tests/hooks/audited.test.sh"
for n in a b c d e; do printf '#!/usr/bin/env bash\nexit 0\n' > "$iso/tests/hooks/$n.test.sh"; done
printf '4 a.test.sh\n3 b.test.sh\n2 c.test.sh\n2 d.test.sh\n1 e.test.sh\n1 quick.test.sh\n' > "$iso/tests/hooks/time-budgets.txt"
: > "$tmp/ran"
for i in 1 2 3; do
  status="$(run_iso "$tmp/shard-$i.out" -u CI HOOK_TEST_SHARD="$i/3")"
  [ "$status" -eq 0 ] || fail "5: shard $i/3 failed: $(cat "$tmp/shard-$i.out")"
  sed -n 's/^PASS \([^ ]*\) .*/\1/p' "$tmp/shard-$i.out" >> "$tmp/ran"
done
[ "$(LC_ALL=C sort "$tmp/ran" | tr '\n' ' ')" = "a.test.sh b.test.sh c.test.sh d.test.sh e.test.sh quick.test.sh " ] \
  || fail "5: the shards did not run every test exactly once: $(LC_ALL=C sort "$tmp/ran" | tr '\n' ' ')"
echo "ok 5: HOOK_TEST_SHARD runs every test in exactly one shard"

# Local heavy runs share one reservation. Use a barrier to prove the two shards
# overlap, and fail one shard to check that we still collect both verdicts.
cat > "$iso/tests/hooks/a.test.sh" <<'EOF'
touch "$PAIR_DIR/a"
for _ in {1..100}; do
  if [ -f "$PAIR_DIR/b" ]; then echo "paired a"; exit 1; fi
  sleep 0.05
done
exit 2
EOF
cat > "$iso/tests/hooks/b.test.sh" <<'EOF'
touch "$PAIR_DIR/b"
for _ in {1..100}; do
  if [ -f "$PAIR_DIR/a" ]; then echo "paired b"; exit 0; fi
  sleep 0.05
done
exit 2
EOF
printf '#!/bin/sh\necho "$*" >> "$PAIR_DIR/lint"\n' > "$tmp/bin/yarn"
rc=0
VERIFICATION_PARENT_TICKET=fixture PAIR_DIR="$tmp" PATH="$tmp/bin:$PATH" TMPDIR="$tmp/runtmp" \
  bash "$iso/tests/hooks/run.sh" --local-shards > "$tmp/pair.log" 2>&1 || rc=$?
[ "$rc" = 1 ] && grep -qx 'paired a' "$tmp/pair.log" && grep -qx 'paired b' "$tmp/pair.log" \
  || fail "6: local shards did not overlap or propagate failure: $(cat "$tmp/pair.log")"
[ "$(cat "$tmp/lint")" = test:lint-src ] || fail "6: expected exactly one source lint"
awk '/^(PASS|FAIL) / { print $2 }' "$tmp/pair.log" | LC_ALL=C sort > "$tmp/paired"
LC_ALL=C sort "$tmp/ran" | cmp - "$tmp/paired" || fail "6: local shards changed test coverage"
# On a quiet host the third shard must participate and its failure must count.
for name in a b c; do
  cat > "$iso/tests/hooks/$name.test.sh" <<'EOF'
name="${0##*/}"
touch "$PAIR_DIR/$name"
for _ in {1..100}; do
  if [ -f "$PAIR_DIR/a.test.sh" ] && [ -f "$PAIR_DIR/b.test.sh" ] && [ -f "$PAIR_DIR/c.test.sh" ]; then
    [ "$name" != c.test.sh ]
    exit $?
  fi
  sleep 0.05
done
exit 2
EOF
done
: > "$tmp/lint"
rc=0
VERIFICATION_PARENT_TICKET=fixture PAIR_DIR="$tmp" PATH="$tmp/bin:$PATH" TMPDIR="$tmp/runtmp" \
  bash "$iso/tests/hooks/run.sh" --local-shards 3 > "$tmp/triple.log" 2>&1 || rc=$?
[ "$rc" = 1 ] && grep -q '^FAIL c.test.sh' "$tmp/triple.log" && \
  [ "$(grep -c '^PASS ' "$tmp/triple.log")" = 5 ] || fail "7: expected only shard three to fail: $(cat "$tmp/triple.log")"
[ "$(cat "$tmp/lint")" = test:lint-src ] || fail "7: expected exactly one source lint"
awk '/^(PASS|FAIL) / { print $2 }' "$tmp/triple.log" | LC_ALL=C sort > "$tmp/triple"
LC_ALL=C sort "$tmp/ran" | cmp - "$tmp/triple" || fail "7: local shards changed test coverage"
echo "all hook-test budget scenarios passed"
