#!/usr/bin/env bash

set -euo pipefail

if [ "$#" -eq 0 ] || { [ "$1" = --all ] && [ "$#" -ne 1 ]; }; then
  printf 'Usage: %s <src file> [src file...] or %s --all\n' "$0" "$0" >&2
  exit 1
fi
if [ "$1" = --all ]; then
  shift
fi

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
if ! "$repo_root/scripts/run-with-mise.sh" yarn lint:src "$@"; then
  exit 2
fi
