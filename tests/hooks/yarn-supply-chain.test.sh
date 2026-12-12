#!/usr/bin/env bash
# Supply-chain settings stay in force (#1984). Offline: the age gate itself needs the registry, so the sandbox check
# (a version published today is "quarantined", a git dependency is blocked) is recorded in the PR, not repeated here.
#
#   - no dependency from a git repository: approvedGitRepositories is empty and yarn.lock resolves nothing from git;
#   - no third-party install scripts: enableScripts is false, and any `built: true` exception is deliberate;
#   - a version must be at least three days old (npmMinimalAgeGate, which Yarn reports in minutes).
#
# Yarn merges arrays from a parent .yarnrc.yml (a worktree nested in the main checkout), so the git allowlist is
# checked in this repository's file itself; the scalars are checked through Yarn, which takes the nearest file. They are
# read as JSON: CI forces colour, and plain `yarn config get` then wraps the value in ANSI codes.
set -u

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RC="$ROOT/.yarnrc.yml"
fail=0
problem() { echo "FAIL: $*"; fail=1; }

grep -qE '^approvedGitRepositories:[[:space:]]*\[\][[:space:]]*$' "$RC" \
  || problem ".yarnrc.yml must set approvedGitRepositories: [] (no dependency may come from git)"

git_resolutions="$(grep -E '^  resolution: ' "$ROOT/yarn.lock" | grep -vE '@(npm|workspace|patch):' || true)"
[ -z "$git_resolutions" ] || problem "yarn.lock resolves a dependency outside the npm registry: $git_resolutions"

scripts="$(cd "$ROOT" && FORCE_COLOR=0 yarn config get --json enableScripts 2>/dev/null | jq -r .)"
[ "$scripts" = "false" ] || problem "enableScripts is '$scripts'; it must be false (opt a package in with dependenciesMeta.<name>.built)"

gate="$(cd "$ROOT" && FORCE_COLOR=0 yarn config get --json npmMinimalAgeGate 2>/dev/null | jq -r .)"
case "$gate" in
  ''|*[!0-9]*) problem "npmMinimalAgeGate is '$gate', not a number of minutes" ;;
  *) [ "$gate" -ge 4320 ] || problem "npmMinimalAgeGate is $gate minutes; it must be at least 4320 (3 days)" ;;
esac

# A `built: true` exception re-enables one package's install script; each one must be visible in review.
built="$(jq -r '(.dependenciesMeta // {}) | to_entries[] | select(.value.built == true) | .key' "$ROOT/package.json")"
if [ -n "$built" ]; then
  echo "note: install scripts re-enabled for: $built"
fi

[ "$fail" = 0 ] && echo "ok yarn-supply-chain"
exit "$fail"
