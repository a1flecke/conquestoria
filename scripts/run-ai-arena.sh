#!/usr/bin/env bash
# #1934, #2313 — the full arena: 24 games of 150 rounds, the current AI against the frozen one, then the report.
# Freeze the opponent first: ./scripts/prepare-arena-baseline.sh <ref>. Run it as `yarn test:arena`. Its worker count
# comes from the capacity slot's admission.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

rm -rf .verification/arena/full
# Both steps run inside one capacity slot, and the report only when every game was played.
sh scripts/run-with-capacity-slot.sh arena -- sh -c '
  yarn vitest run --config vitest.arena.config.ts simulation/arena/full/ --no-isolate --experimental.fsModuleCache &&
  yarn vitest run --config vitest.arena.config.ts simulation/arena/arena.test.ts --disableConsoleIntercept
'
