#!/bin/sh
# read-verification-proof.sh [--composable-only] <capability>... (#1166)
#
# Exits 0 (and prints `STATUS: satisfied`) only when this worktree holds
# verification proof(s) covering every requested capability for EXACTLY the
# current clean HEAD. Otherwise exits 1 and prints `STATUS: unsatisfied` plus
# the reason on stderr. It never starts any verification itself.
#
# Proof sources (all under $VERIFY_PR_ARTIFACT_DIR or <worktree>/.verification):
#   - pr-verification.status  (from scripts/verify-pr.sh; skipped when --composable-only)
#   - build.status            (from scripts/run-verified-build.sh)
#   - full-suite.status       (from scripts/run-durable-test-suite.sh, unfiltered full scope)
#
# Capabilities: build, test:regular, test:full. `test:full` satisfies `test:regular`.
#
# Validity rules (enforced per proof file):
#   - proof_format=1
#   - recorded worktree path and HEAD equal the current ones
#   - current worktree is clean (porcelain empty, untracked files included)
#   - exit_code=0

set -eu

composable_only=0
if [ "${1:-}" = '--composable-only' ]; then
  composable_only=1
  shift
fi

[ "$#" -ge 1 ] || {
  echo 'Usage: read-verification-proof.sh [--composable-only] <capability>...' >&2
  exit 2
}

# Its main caller is the git pre-push hook, and git exports GIT_DIR and friends
# to hooks. Resolve the repository from this script's location only.
for hook_git_var in $(git rev-parse --local-env-vars 2>/dev/null); do
  unset "$hook_git_var"
done

script_dir="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(git -C "$script_dir" rev-parse --show-toplevel)"
artifact_dir="${VERIFY_PR_ARTIFACT_DIR:-$repo_root/.verification}"
current_head="$(git -C "$repo_root" rev-parse HEAD)"

unsatisfied() {
  echo 'STATUS: unsatisfied'
  echo "verification proof: $1" >&2
  exit 1
}

field() {
  sed -n "s/^$2=//p" "$1" | head -n 1
}

[ -z "$(git -C "$repo_root" status --porcelain=v1 --untracked-files=all)" ] \
  || unsatisfied 'worktree is not clean.'

valid_caps_from() {
  p_file="$1"
  [ -f "$p_file" ] || return 1
  [ "$(field "$p_file" proof_format)" = '1' ] || return 1
  [ "$(field "$p_file" worktree)" = "$repo_root" ] || return 1
  [ "$(field "$p_file" head)" = "$current_head" ] || return 1
  [ "$(field "$p_file" exit_code)" = '0' ] || return 1
  p_caps="$(field "$p_file" capabilities)"
  [ -n "$p_caps" ] || return 1
  printf '%s\n' "$p_caps"
}

caps_satisfy() {
  pool=",$1,"
  shift
  for req in "$@"; do
    case "$req" in
      build) wanted=',build,' ;;
      test:full) wanted=',test:full,' ;;
      test:regular)
        case "$pool" in
          *,test:regular,*|*,test:full,*) continue ;;
        esac
        return 1
        ;;
      *)
        echo "read-verification-proof.sh: unknown capability '$req'" >&2
        exit 2
        ;;
    esac
    case "$pool" in
      *"$wanted"*) ;;
      *) return 1 ;;
    esac
  done
  return 0
}

# Validate requested capability names upfront (unknown capability exits 2).
for req in "$@"; do
  case "$req" in
    build|test:full|test:regular) ;;
    *)
      echo "read-verification-proof.sh: unknown capability '$req'" >&2
      exit 2
      ;;
  esac
done

# 1. Single-file verify:pr proof (unless --composable-only).
if [ "$composable_only" -eq 0 ]; then
  pr_caps="$(valid_caps_from "$artifact_dir/pr-verification.status" 2>/dev/null || true)"
  if [ -n "$pr_caps" ] && caps_satisfy "$pr_caps" "$@"; then
    echo 'STATUS: satisfied'
    printf 'verification proof: %s satisfied by verify:pr evidence for %s.\n' "$*" "$current_head"
    exit 0
  fi
fi

# 2. Composable independent clean-HEAD proofs (build.status + full-suite.status).
combined_caps=''
sources=''
for pair in "build:$artifact_dir/build.status" "full-suite:$artifact_dir/full-suite.status"; do
  src_name="${pair%%:*}"
  src_file="${pair#*:}"
  src_caps="$(valid_caps_from "$src_file" 2>/dev/null || true)"
  if [ -n "$src_caps" ]; then
    if [ -n "$combined_caps" ]; then combined_caps="$combined_caps,$src_caps"; else combined_caps="$src_caps"; fi
    if [ -n "$sources" ]; then sources="$sources+$src_name"; else sources="$src_name"; fi
  fi
done

if [ -n "$combined_caps" ] && caps_satisfy "$combined_caps" "$@"; then
  echo 'STATUS: satisfied'
  printf 'verification proof: %s satisfied by %s evidence for %s.\n' "$*" "$sources" "$current_head"
  exit 0
fi

unsatisfied "no matching clean-HEAD proof for $* (run yarn verify:pr or yarn build + yarn test:durable)."
