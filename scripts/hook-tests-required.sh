#!/bin/sh
# Does the current change need the hook suite in the local push gate? (#2110)
#
# The hook suite is about 720 s of the local regular selection on a loaded host, and CI's hooks job runs all of it
# on every pull request anyway. So the local gate runs it only when the change set needs it, decided by THE
# required-evidence contract (`scripts/verification-impact.mjs`, rule "hooks"), never by a second list kept here.
#
# Exit 0: run the hook suite. Exit 1: the change set does not need it.
# Fails safe: anything this cannot decide (no git, no node, no base ref, unreadable output) means "run it".
# VERIFY_HOOK_TESTS=always forces it.
set -u

[ "${VERIFY_HOOK_TESTS:-auto}" = always ] && exit 0

script_dir="$(cd "$(dirname "$0")" && pwd)"
impact="$(node "$script_dir/verification-impact.mjs" --json 2>/dev/null)" || exit 0
case "$impact" in
  *'"evidence"'*) ;;
  *) exit 0 ;;
esac
case "$impact" in
  *'"id": "hooks"'*) exit 0 ;;
esac
exit 1
