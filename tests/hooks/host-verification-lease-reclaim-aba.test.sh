#!/usr/bin/env bash
# #1612: a waiter must never delete a lock record other than the one it judged abandoned.
#
# The original failure was an ABA race: a waiter read a lock's owner record, the owner released and exited, a new holder
# claimed the same lock, and the waiter -- now finding the old owner dead -- removed the lock by name, deleting the live
# holder's record. hvl_owner_reclaim therefore takes the record that was judged and removes only that. The worktree's
# durable lock is the lock that uses it.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$ROOT/scripts/host-verification-lease.sh"

tmpdir="$(mktemp -d)"
w_pid=""
cleanup() {
  [ -z "$w_pid" ] || kill "$w_pid" 2>/dev/null || true
  rm -rf "$tmpdir"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# --- 1. what counts as abandoned -----------------------------------------------------------------------------------
# A live owner whose own `ps` failed when it claimed left an empty start marker. That is inconclusive, never proof of
# death: before #1612 it was read as a reused pid and a live holder's lock was stolen.
sleep 300 & w_pid=$!
judge() { sh -c '. "$1"; hvl_record_is_live "$2"' _ "$LIB" "$1"; }
marker="$(sh -c '. "$1"; hvl_start_marker "$2"' _ "$LIB" "$w_pid")"
[ -n "$marker" ] || fail "no start marker for a live process"
judge "$(printf 'pid=%s\nstart_marker=%s' "$w_pid" "$marker")" || fail "a live owner was judged abandoned"
judge "$(printf 'pid=%s\nstart_marker=' "$w_pid")" || fail "a live owner with an empty recorded start marker was judged abandoned"
! judge "$(printf 'pid=%s\nstart_marker=long gone' "$w_pid")" || fail "a reused pid was judged live"
kill "$w_pid"; wait "$w_pid" 2>/dev/null || true
! judge "$(printf 'pid=%s\nstart_marker=%s' "$w_pid" "$marker")" || fail "a dead owner was judged live"
w_pid=""

# --- 2. the primitives directly ------------------------------------------------------------------------------------
dir="$tmpdir/primitives"; mkdir -p "$dir/lock"
owner="$dir/lock/owner"
(
  set -eu
  . "$LIB"
  rec_a="$(printf 'pid=1\nclaim_id=a')"
  rec_b="$(printf 'pid=2\nclaim_id=b')"

  hvl_owner_claim "$owner" "$rec_a" || fail "claim on a free lock did not win"
  [ "$(hvl_owner_read "$owner")" = "$rec_a" ] || fail "the claimed record is not what was written"
  st=0; hvl_owner_claim "$owner" "$rec_b" || st=$?
  [ "$st" -eq 1 ] || fail "a second claim did not lose (status $st)"
  [ "$(hvl_owner_read "$owner")" = "$rec_a" ] || fail "a losing claim changed the record"
  [ -z "$(ls -A "$dir/lock" | grep -v '^owner$' || true)" ] || fail "a claim left staging files: $(ls -A "$dir/lock")"

  # Reclaiming with an out-of-date snapshot never deletes the current record.
  hvl_owner_reclaim "$owner" "$rec_b" && fail "reclaim deleted a record other than the one it was given"
  [ "$(hvl_owner_read "$owner")" = "$rec_a" ] || fail "an out-of-date reclaim changed the record"

  # Exactly one waiter gets the right to reclaim one record: a live holder of that record's token blocks the rest.
  sleep 300 & holder=$!
  token="$(hvl_reclaim_token "$owner" "$rec_a")"
  printf 'pid=%s\nstart_marker=\n' "$holder" > "$token"
  hvl_owner_reclaim "$owner" "$rec_a" && fail "a second waiter reclaimed a record another live waiter was already reclaiming"
  [ "$(hvl_owner_read "$owner")" = "$rec_a" ] || fail "the blocked reclaim changed the record"
  kill "$holder"; wait "$holder" 2>/dev/null || true

  # ...and a waiter that died holding the token does not wedge the lock: the next one takes over.
  hvl_owner_reclaim "$owner" "$rec_a" || fail "a token left by a dead waiter blocked reclaim forever"
  [ ! -e "$owner" ] || fail "the reclaim did not remove the record"
  [ ! -e "$dir/lock" ] || fail "the reclaim left the lock directory behind: $(ls -A "$dir/lock")"
  [ -z "$(ls -A "$dir" | grep '^\.reclaim' || true)" ] || fail "the reclaim left its tokens behind: $(ls -A "$dir")"
) || exit 1

# --- 3. the durable worktree lock uses the same primitives ---------------------------------------------------------
grep -q 'hvl_owner_claim "\$lock_dir/pid"' "$ROOT/scripts/run-durable-test-suite.sh" \
  && grep -q 'hvl_owner_reclaim "\$lock_dir/pid"' "$ROOT/scripts/run-durable-test-suite.sh" \
  || fail "run-durable-test-suite.sh acquire_lock must claim and reclaim through hvl_owner_claim/hvl_owner_reclaim"
! grep -n 'rmdir "\$lock_dir" 2>/dev/null || ! mkdir' "$ROOT/scripts/run-durable-test-suite.sh" \
  || fail "run-durable-test-suite.sh still replaces a stale lock by name"

echo "all host-verification-lease reclaim (ABA) scenarios passed"
