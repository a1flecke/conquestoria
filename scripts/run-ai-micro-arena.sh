#!/usr/bin/env bash
# #2306 — the Micro-Arena: sixty paired games on small boards, the current AI against the frozen one, then the report.
# Freeze the opponent first: ./scripts/prepare-arena-baseline.sh <ref>. Run it as `yarn test:ai-micro-arena`. Its worker
# count comes from the capacity slot's admission.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

rm -rf .verification/arena/micro
# Both steps run inside one capacity slot, and the report only when every game was played.
sh scripts/run-with-capacity-slot.sh arena -- sh -c '
  yarn vitest run --config vitest.arena.config.ts simulation/arena/micro/ --no-isolate --experimental.fsModuleCache &&
  yarn vitest run --config vitest.arena.config.ts simulation/arena/micro-arena.test.ts --disableConsoleIntercept
'
