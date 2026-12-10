#!/usr/bin/env bash
# Keep mise's Yarn runtime aligned with the package-manager contract.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
package_yarn="$(sed -n 's/^[[:space:]]*"packageManager":[[:space:]]*"yarn@\([^"]*\)",*$/\1/p' "$ROOT/package.json")"
mise_yarn="$(sed -n 's/^yarn = "\([^"]*\)"/\1/p' "$ROOT/mise.toml")"

[ -n "$package_yarn" ] || {
  echo "package.json does not pin Yarn"
  exit 1
}
[ -n "$mise_yarn" ] || {
  echo "mise.toml does not pin Yarn"
  exit 1
}

[ "$mise_yarn" = "$package_yarn" ] || {
  echo "Yarn version mismatch: mise=$mise_yarn packageManager=$package_yarn"
  exit 1
}

# #1983: CI runs the Node version agents verify with locally. Every `node-version:` in every workflow must equal
# mise.toml's [tools] node pin, so bumping one without the other fails the hooks job.
mise_node="$(sed -n 's/^node = "\([^"]*\)"/\1/p' "$ROOT/mise.toml")"
[ -n "$mise_node" ] || {
  echo "mise.toml does not pin Node"
  exit 1
}

workflow_pins="$(grep -Hn 'node-version:' "$ROOT"/.github/workflows/*.yml || true)"
[ -n "$workflow_pins" ] || {
  echo "no workflow sets node-version; keep CI on mise.toml's Node ($mise_node) explicitly"
  exit 1
}

node_mismatches="$(printf '%s\n' "$workflow_pins" | while IFS= read -r line; do
  pin="$(printf '%s' "$line" | sed -n "s/.*node-version:[[:space:]]*['\"]\{0,1\}\([^'\"[:space:]]*\).*/\1/p")"
  [ "$pin" = "$mise_node" ] || printf '  %s\n' "${line#"$ROOT"/}"
done)"
[ -z "$node_mismatches" ] || {
  echo "Node version mismatch: mise.toml pins $mise_node, but these workflow lines differ:"
  printf '%s\n' "$node_mismatches"
  exit 1
}
