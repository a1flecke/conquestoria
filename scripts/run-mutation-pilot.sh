#!/usr/bin/env bash
# #1987: Explicit/weekly StrykerJS mutation-testing pilot on six high-risk modules.
# Never wired into pre-push or regular CI shards.
#
# Because Yarn PnP resolves packages relative to the worktree's `.pnp.cjs`, Stryker runs with
# `inPlace: true`. This wrapper refuses a dirty tracked tree so Stryker's restore can never
# clobber uncommitted edits.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "$ROOT"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "run-mutation-pilot.sh: refusing --inPlace mutation run on a dirty tracked tree. Commit or clean first." >&2
  exit 2
fi

mkdir -p .verification
cleanup() {
  rm -f "$ROOT"/stryker-setup-*.js
}
trap cleanup EXIT
"$ROOT/scripts/run-with-mise.sh" yarn stryker run "$@"
