#!/usr/bin/env bash
# A lease record a test writes by hand must be one the library could have written.
#
# host-verification-lease-interrupt-every-step.test.sh seeded its "dead owner" with `host=` where the library writes
# and reads `hostname=`. hvl_is_stale judges a mutex record without a hostname by the 10-second short grace instead of
# its pid, so every one of the scenario's 19 steps still passed, each up to 10 seconds later: two minutes of sleep that
# took the hooks CI job past its 10-minute limit with no failing test.
#
# The library lists the fields its writers produce (HVL_RECORD_FIELDS) and, under every hook test, audits each record a
# judge reads (hvl_audit_record; tests/hooks/run.sh fails the test on any audit line). This test keeps that list
# honest and proves the audit fires:
#   1. HVL_RECORD_FIELDS is exactly the set of fields in the writers' printf formats;
#   2. every field a judge reads is one a writer produces;
#   3. the misspelt fixture is reported (unknown field, and a mutex pid without a hostname), and still reclaimed;
#   4. a record from the library's own writer is reclaimed at once, with nothing reported;
#   5. a slot record whose pid field is misspelt is reported by the slot judge;
#   6. the audit is total: under `set -euo pipefail`, with an unwritable audit file, it returns 0.

set -eu
unset CI HOST_VERIFICATION_LEASE_DISABLE HVL_CAPACITY_LANE HVL_DEBUG_TRACE HVL_RECORD_AUDIT_FILE || true

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$ROOT/scripts/host-verification-lease.sh"
RUNNER="$ROOT/scripts/run-under-host-lease.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

declared="$(sh -c '. "$1"; printf "%s\n" $HVL_RECORD_FIELDS' _ "$LIB" | LC_ALL=C sort)"
[ -n "$declared" ] || fail "HVL_RECORD_FIELDS is empty"
[ -z "$(printf '%s\n' "$declared" | uniq -d)" ] || fail "HVL_RECORD_FIELDS lists a field twice"

# --- 1. the declared fields are the writers' fields ----------------------------------------------------------------
# A record writer is a printf whose format names fields separated by \n: the library's own, and the durable lock's.
writer_fields() {
  awk '{ while (match($0, /printf '\''[^'\'']*'\''/)) { print substr($0, RSTART + 8, RLENGTH - 9); $0 = substr($0, RSTART + RLENGTH) } }' "$@" |
    awk '{ n = split($0, parts, /\\n/); for (i = 1; i <= n; i++) if (match(parts[i], /^[a-z_]+=/)) print substr(parts[i], 1, RLENGTH - 1) }' |
    LC_ALL=C sort -u
}
grep -E '^[[:space:]]*lock_record=' "$ROOT/scripts/run-durable-test-suite.sh" > "$tmp/durable-lock-writer"
[ -s "$tmp/durable-lock-writer" ] || fail "1: run-durable-test-suite.sh no longer builds lock_record; update this test"
written="$(writer_fields "$LIB" "$tmp/durable-lock-writer")"
[ "$written" = "$declared" ] || fail "1: HVL_RECORD_FIELDS does not match the writers' fields
  only declared: $(comm -23 <(printf '%s\n' "$declared") <(printf '%s\n' "$written") | tr '\n' ' ')
  only written:  $(comm -13 <(printf '%s\n' "$declared") <(printf '%s\n' "$written") | tr '\n' ' ')"
echo "ok 1: HVL_RECORD_FIELDS is exactly the fields the writers produce"

# --- 2. every field a judge reads is written ---------------------------------------------------------------------------
read_fields="$(grep -ohE 'hvl_record_field "[^"]*" [a-z_]+' "$LIB" | awk '{ print $NF }' | LC_ALL=C sort -u)"
[ -n "$read_fields" ] || fail "2: found no hvl_record_field reads; update this test"
unwritten="$(comm -23 <(printf '%s\n' "$read_fields") <(printf '%s\n' "$declared") | tr '\n' ' ')"
[ -z "$unwritten" ] || fail "2: the library reads field(s) no writer produces: $unwritten"
echo "ok 2: every field the library reads is one a writer produces"

# --- 3. the misspelt mutex fixture is reported, and the waiter still gets the lease ---------------------------------
root="$tmp/misspelt/root"
mkdir -p "$root/active"
printf 'pid=999999\nstart_marker=gone\nhost=%s\ncommand=dead\n' "$(uname -n)" > "$root/active/owner"
HVL_RECORD_AUDIT_FILE="$tmp/misspelt.audit" HOST_VERIFICATION_LEASE_ROOT="$root" HOST_VERIFICATION_LEASE_SHORT_GRACE=0 \
  sh "$RUNNER" after-misspelt -- true > "$tmp/misspelt.log" 2>&1 || fail "3: the waiter failed ($(cat "$tmp/misspelt.log"))"
grep -q 'mutex: field(s) no writer produces: host' "$tmp/misspelt.audit" 2>/dev/null \
  || fail "3: the audit did not name the misspelt field ($(cat "$tmp/misspelt.audit" 2>/dev/null || echo 'no audit'))"
grep -q 'mutex: pid 999999 without a hostname is judged by the short grace' "$tmp/misspelt.audit" \
  || fail "3: the audit did not report the pid it could not judge ($(cat "$tmp/misspelt.audit"))"
echo "ok 3: a misspelt mutex fixture is reported, and still reclaimed"

# --- 4. the writer's own record is reclaimed at once, and nothing is reported ---------------------------------------
root="$tmp/written/root"
mkdir -p "$root/active"
# A process that has exited by the time it is judged: the record is the real writer's, its pid is gone.
sh -c '. "$1"; HVL_SELF_HOST="$(hvl_hostname)"; HVL_SELF_MARKER="$(hvl_start_marker "$$")"; HVL_LABEL=gone; hvl_metadata_record' \
  _ "$LIB" > "$root/active/owner"
grep -q '^hostname=.' "$root/active/owner" || fail "4: the writer produced no hostname"
# A grace of an hour: were this record judged by its grace, the waiter would never finish inside the bound below.
HVL_RECORD_AUDIT_FILE="$tmp/written.audit" HOST_VERIFICATION_LEASE_ROOT="$root" HOST_VERIFICATION_LEASE_SHORT_GRACE=3600 \
  sh "$RUNNER" after-dead -- sh -c 'echo reclaimed' > "$tmp/written.log" 2>&1 &
waiter=$!
i=0
while kill -0 "$waiter" 2>/dev/null && [ "$i" -lt 150 ]; do sleep 0.1; i=$((i + 1)); done
if kill -0 "$waiter" 2>/dev/null; then
  kill "$waiter" 2>/dev/null || true
  fail "4: a dead owner the library wrote was not reclaimed within 15s: it was judged by its grace"
fi
wait "$waiter" || fail "4: the waiter failed ($(cat "$tmp/written.log"))"
grep -q reclaimed "$tmp/written.log" || fail "4: the job never ran ($(cat "$tmp/written.log"))"
[ ! -s "$tmp/written.audit" ] || fail "4: the audit reported the library's own record: $(cat "$tmp/written.audit")"
echo "ok 4: a record the library wrote is reclaimed by its pid, and nothing is reported"

# --- 5. the slot judge reports a misspelt pid field --------------------------------------------------------------------
scope="$tmp/slot"
mkdir -p "$scope/root" "$scope/budget/slot-0"
printf 'pdi=999999\nstart_marker=gone\ncommand=dead\n' > "$scope/budget/slot-0/owner"
HVL_RECORD_AUDIT_FILE="$tmp/slot.audit" HOST_VERIFICATION_LEASE_ROOT="$scope/root" HOST_VERIFICATION_BACKGROUND_BUDGET=1 \
  HOST_VERIFICATION_LEASE_SHORT_GRACE=0 sh -c '. "$1"; hvl_acquire_budget_slot full; hvl_release_budget_slot' _ "$LIB" \
  > "$tmp/slot.log" 2>&1 || fail "5: the slot was not acquired ($(cat "$tmp/slot.log"))"
grep -q 'slot: field(s) no writer produces: pdi' "$tmp/slot.audit" 2>/dev/null \
  || fail "5: the slot judge did not report the misspelt pid field ($(cat "$tmp/slot.audit" 2>/dev/null || echo 'no audit'))"
echo "ok 5: a slot record with a misspelt pid field is reported"

# --- 6. the audit is total -------------------------------------------------------------------------------------------
bash -c '
  set -euo pipefail
  . "$1"
  HVL_RECORD_AUDIT_FILE=/nonexistent/dir/audit hvl_audit_record mutex "$(printf "pid=1\nbogus=x")"
  HVL_RECORD_AUDIT_FILE=/nonexistent/dir/audit hvl_audit_record slot "not a record"
  hvl_audit_record mutex "$(printf "pid=1\nbogus=x")"
  echo survived
' _ "$LIB" > "$tmp/total.log" 2>&1 || fail "6: the audit failed its caller ($(cat "$tmp/total.log"))"
grep -qx survived "$tmp/total.log" || fail "6: the audit ended its caller ($(cat "$tmp/total.log"))"
echo "ok 6: the audit never fails its caller"

echo "all lease-record schema scenarios passed"
