#!/usr/bin/env bash
# #2306 — the AI inner loop: the Layer 1 invariants (tests/engine/ai/invariants) and the Layer 2 MicroBoard puzzles
# (tests/engine/ai/puzzles). Two Vitest processes of one worker each run side by side, because a single process spends most of
# the time importing the game. Files share that import (--no-isolate) and transforms are cached between runs.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

run() {
  VITEST_MAX_WORKERS=1 ./scripts/run-with-mise.sh yarn vitest run "$1" --no-isolate --experimental.fsModuleCache
}

logs="$(mktemp -d)"
trap 'rm -rf "$logs"' EXIT

run tests/engine/ai/invariants >"$logs/invariants" 2>&1 &
invariants_pid=$!
status=0
run tests/engine/ai/puzzles >"$logs/puzzles" 2>&1 || status=1
wait "$invariants_pid" || status=1

cat "$logs/invariants" "$logs/puzzles"
exit "$status"
