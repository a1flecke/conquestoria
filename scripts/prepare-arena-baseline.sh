#!/bin/sh
# #1934 Phase 0: extract a frozen AI for the arena.
#
#   ./scripts/prepare-arena-baseline.sh <git-ref>
#
# Writes the ref's whole `src/` tree to `.verification/arena-baseline/src` (ignored) and records the resolved commit in
# `.verification/arena-baseline/baseline.json`. `vitest.arena.config.ts` loads that tree as the frozen side of the
# arena, resolving its `@/` imports inside it. Read-only for the repository: `git archive` never touches the index, the
# working tree or any ref. The ref must name a commit that has a `src/` tree.
set -eu

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <git-ref>" >&2
  exit 2
fi

root=$(git rev-parse --show-toplevel)
sha=$(git -C "$root" rev-parse --verify --quiet "$1^{commit}") || {
  echo "prepare-arena-baseline: '$1' is not a commit" >&2
  exit 2
}
dir="$root/.verification/arena-baseline"
staging="$root/.verification/arena-baseline.staging.$$"

trap 'rm -rf "$staging"' EXIT INT TERM
rm -rf "$staging"
mkdir -p "$staging"
git -C "$root" archive --format=tar "$sha" src | tar -x -C "$staging"
if [ ! -d "$staging/src" ]; then
  echo "prepare-arena-baseline: $sha has no src/ tree" >&2
  exit 1
fi
printf '{\n  "ref": "%s",\n  "sha": "%s"\n}\n' "$1" "$sha" > "$staging/baseline.json"

rm -rf "$dir"
mv "$staging" "$dir"
trap - EXIT INT TERM
echo "arena baseline: $1 ($sha) -> $dir"
