#!/usr/bin/env bash
# dev-server.sh stops the WHOLE server tree or says it cannot (#1564 follow-up): in a sandbox that refuses `ps`, with no
# process listing at all, when the server ignores TERM, and when a supervisor outlives its own record.
# The ordinary lifecycle is dev-server.test.sh.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/dev-server.sh"
TMP="$(cd "$(mktemp -d)" && pwd -P)"
export DEV_SERVER_REGISTRY="$TMP/registry"
export DEV_SERVER_NO_WAIT=1
export DEV_SERVER_POLL_SECONDS=1
MARK=$$   # makes every fake server's command line unique to this run
# shellcheck source=../../scripts/host-verification-lease.sh
. "$ROOT/scripts/host-verification-lease.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }

SERVER_PIDS=''   # every tree this test started, noted while it was whole: a failing scenario must not leak what it tests
note_tree() { SERVER_PIDS="$SERVER_PIDS $(hvl_job_tree_pids "$(rec_value "$(record_of)" child)")"; }

cleanup() {
  for rec in "$DEV_SERVER_REGISTRY"/*/record; do
    [ -f "$rec" ] || continue
    p="$(rec_value "$rec" pid)"
    [ "$p" = 99999999 ] || kill -KILL "$p" 2>/dev/null || true
  done
  for p in $SERVER_PIDS; do
    case "$(ps -o command= -p "$p" 2>/dev/null || true)" in *sleep*) kill -KILL "$p" 2>/dev/null || true ;; esac
  done
  rm -rf "$TMP"
}
trap cleanup EXIT

make_repo() {
  d="$TMP/$1"
  mkdir -p "$d"
  git -C "$d" init -q
  git -C "$d" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
  printf '%s\n' "$d"
}

in_repo() { # in_repo <dir> <args...>  (the dev-server script is always the repo's own)
  d="$1"; shift
  (cd "$d" && sh "$SCRIPT" "$@")
}

marker_alive() { ps -eo command= | grep -F "sleep $1" | grep -v grep >/dev/null 2>&1; }

wait_until() { # wait_until <seconds> <command...>
  limit="$1"; shift
  i=0
  while [ "$i" -lt $((limit * 10)) ]; do
    if "$@"; then return 0; fi
    sleep 0.1; i=$((i + 1))
  done
  return 1
}

record_of() { ls "$DEV_SERVER_REGISTRY"/*/record 2>/dev/null | head -n 1; }
rec_value() { sed -n "s/^$2=//p" "$1" | head -n 1; }

# ---- 1. a sandbox that refuses `ps` (macOS: /bin/ps is setuid) must not turn stop/expiry/reap into a leak ----------------
# An 8-day-old server was exactly this: started in an agent sandbox, `stop` saw only the top pid of its tree, signalled
# that one, deleted the record and reported success while Vite, two levels down, kept running with nothing tracking it.
NOPS="$TMP/nops"; mkdir -p "$NOPS"
printf '#!/bin/sh\necho "ps: Operation not permitted" >&2\nexit 71\n' > "$NOPS/ps"; chmod +x "$NOPS/ps"
BLIND="$TMP/blind"; mkdir -p "$BLIND"
cp "$NOPS/ps" "$BLIND/ps"; cp "$NOPS/ps" "$BLIND/pgrep"
gone() { ! marker_alive "$1"; }
no_records() { [ -z "$(record_of)" ]; }

SLEEP_G=$((46000 + MARK % 1000))
export DEV_SERVER_COMMAND="sh -c 'sleep $SLEEP_G; :'; :"     # sh -> sh -> sleep, the shape of sh -> yarn -> vite
G="$(make_repo wt-g)"
PATH="$NOPS:$PATH" in_repo "$G" start >/dev/null
wait_until 5 marker_alive "$SLEEP_G" || fail "server did not start for the sandbox test"; note_tree
PATH="$NOPS:$PATH" in_repo "$G" status | grep -q '^LIVE ' || fail "a live server reads as dead when ps is refused"
PATH="$NOPS:$PATH" in_repo "$G" reap | grep -q "nothing to reap" || fail "reap without ps touched a live, in-date server"
marker_alive "$SLEEP_G" || fail "reap without ps stopped a live, in-date server"
PATH="$NOPS:$PATH" in_repo "$G" stop >/dev/null
wait_until 5 gone "$SLEEP_G" || fail "stop without ps reported success and left the server running"
no_records || fail "stop without ps left a record"
DEV_SERVER_TTL_SECONDS=1 PATH="$NOPS:$PATH" in_repo "$G" start >/dev/null
note_tree
wait_until 15 no_records || fail "the lifetime did not end a server started without ps"
wait_until 5 gone "$SLEEP_G" || fail "a server started without ps outlived its lifetime"
echo "ok 1: without ps, status/reap/stop and the lifetime still see the whole tree"

# ---- 2. when nothing can list processes, refuse: never start what cannot be stopped, never claim a stop ----------------
if PATH="$BLIND:$PATH" in_repo "$G" start >/dev/null 2>&1; then fail "start must refuse when it could not stop the server"; fi
no_records || fail "a refused start left a record"
in_repo "$G" start >/dev/null
wait_until 5 marker_alive "$SLEEP_G" || fail "server did not start for the blind-stop test"; note_tree
if PATH="$BLIND:$PATH" in_repo "$G" stop >/dev/null 2>&1; then fail "stop claimed success without seeing the server's processes"; fi
if PATH="$BLIND:$PATH" in_repo "$G" reap >/dev/null 2>&1; then fail "reap must refuse without a process listing"; fi
PATH="$BLIND:$PATH" in_repo "$G" status | grep -q '^UNKNOWN ' || fail "status must say it cannot tell"
[ -n "$(record_of)" ] || fail "a refused stop or reap dropped the record of a running server"
marker_alive "$SLEEP_G" || fail "a refused stop or reap still signalled the server"
in_repo "$G" stop >/dev/null
wait_until 5 gone "$SLEEP_G" || fail "the kept record did not let a later stop end the server"
echo "ok 2: with no process listing, start/stop/reap refuse and keep the record"

# ---- 3. a server that ignores TERM is killed even after its parent has gone ---------------------------------------------
SLEEP_I=$((47000 + MARK % 1000))
export DEV_SERVER_COMMAND="sh -c 'trap \"\" TERM; exec sleep $SLEEP_I'; :"   # the parent dies on TERM; the ignoring child is reparented
in_repo "$G" start >/dev/null
wait_until 5 marker_alive "$SLEEP_I" || fail "server did not start for the escalation test"; note_tree
DEV_SERVER_TERM_WAIT_SECONDS=1 in_repo "$G" stop >/dev/null
wait_until 15 gone "$SLEEP_I" || fail "a TERM-ignoring server survived stop because its parent was already gone"
echo "ok 3: escalation reaches a reparented process"

# ---- 4. a supervisor that is ending removes only its own record ---------------------------------------------------------
export DEV_SERVER_COMMAND="sleep 2"
in_repo "$G" start >/dev/null
rec="$(record_of)"; sup="$(rec_value "$rec" pid)"
sed 's/^pid=.*/pid=99999999/' "$rec" > "$rec.new"; mv "$rec.new" "$rec"     # a later server now owns this worktree's record
wait_until 15 bash -c "! kill -0 $sup 2>/dev/null" || fail "the supervisor did not end with its server"
[ -f "$rec" ] || fail "an ending supervisor deleted another server's record"
rm -rf "$(dirname "$rec")"
echo "ok 4: a supervisor removes only its own record"

echo "dev-server-whole-tree.test.sh: all scenarios passed"
