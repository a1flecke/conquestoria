#!/usr/bin/env bash
# The lease library is sourced by sh scripts AND by scripts that run under `set -euo pipefail`
# (scripts/run-ai-long-horizon.sh). Its value helpers are pipelines or reads that fail when the thing they read has
# just vanished (an owner pid that exited, a metadata file that was released). Under `sh` that failure is invisible
# (a pipeline's status is its last command's); under pipefail+errexit an assignment such as
#   fresh="$(hvl_start_marker "$owner_pid")"
# aborts the WHOLE script with exit 1. A CI flake was exactly that (#1403): the recorded owner exited between
# `hvl_pid_is_live` and the marker read, and the waiting campaign died with it.
#
# Contract pinned here:
#   1. every value-returning helper is TOTAL: it returns 0 (and prints nothing) for a dead pid / missing file;
#   2. no new `$(hvl_<helper> ...)` assignment may appear for a helper this test does not know is total.
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$ROOT/scripts/host-verification-lease.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# --- 1. totality of the value helpers under pipefail + errexit ---------------------------------------------------
bash -c '
set -euo pipefail
. "$1"
dead=99999999
out="$(hvl_start_marker "$dead")";            [ -z "$out" ]
out="$(hvl_job_tree_pids "$dead")";           [ "$out" = "$dead" ]
out="$(hvl_path_hash "x")";                   [ -n "$out" ]
out="$(hvl_nonce)";                           [ -n "$out" ]
out="$(hvl_owner_read "/nonexistent/owner")"; [ -z "$out" ]
out="$(hvl_record_field "" pid)";             [ -z "$out" ]
out="$(hvl_record_field "$(printf "pid=7\nlabel=x")" label)"; [ "$out" = x ]
out="$(hvl_detect_branch "/nonexistent/dir")"; [ -n "$out" ]
out="$(hvl_detect_agent "/nonexistent/dir" "unknown")"; [ -n "$out" ]
echo reached-end
' _ "$LIB" | grep -q '^reached-end$' || fail "a value helper is not total under set -euo pipefail"

# --- 2. structural guard: only known-total helpers may feed an unguarded `$(...)` assignment ---------------------
TOTAL="hvl_start_marker hvl_nonce hvl_owner_read hvl_record_field hvl_job_tree_pids hvl_path_hash hvl_now hvl_resolve_host_scope_dir hvl_detect_branch hvl_detect_agent hvl_agent_env_table hvl_reclaim_token"
# Lines that already guard the substitution with `||` are safe whatever the helper does.
unguarded_helpers() {
  grep -h '\$(hvl_' "$@" | grep -v '||' | grep -ohE '\$\((hvl_[a-z_]+)' | sed 's/^\$(//' | sort -u
}
unknown_helpers() {
  for helper in $(unguarded_helpers "$@"); do
    case " $TOTAL " in *" $helper "*) ;; *) echo "$helper" ;; esac
  done
}

# Earned control: the guard must flag a new, unguarded, unlisted helper (and accept a guarded one).
printf 'x="$(hvl_brand_new_reader "$1")"\ny="$(hvl_other "$1" || true)"\n' > "$tmp/new.sh"
[ "$(unknown_helpers "$tmp/new.sh")" = "hvl_brand_new_reader" ] || fail "the structural guard did not flag a new unguarded helper"

unknown="$(unknown_helpers "$LIB" "$ROOT"/scripts/*.sh)"
[ -z "$unknown" ] || fail "unguarded \$(...) use of a helper that is not on the totality list ($unknown): make it total under pipefail and add it to TOTAL in this test"

echo "all host-verification-lease pipefail scenarios passed"
