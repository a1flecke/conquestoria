#!/usr/bin/env bash
# #2253 — Fast (< 25 s) shift-left AI & neutral computer-player verification probe.
# Runs the 12 decoupled 1-5-turn situation & loveability puzzles across Major AI,
# Barbarians, Pirates, and Beasts plus the 20-turn Era 1 / Era 5 / Era 9 Epoch probes
# evaluated by AIQualityScorecard.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VITEST_MAX_WORKERS=2 ./scripts/run-with-mise.sh yarn vitest run \
  -t "#2253" \
  tests/engine/ai/ai-tactics.test.ts \
  tests/engine/ai/ai-personality.test.ts \
  tests/systems/barbarian-system.test.ts \
  tests/systems/pirate-behavior.test.ts \
  tests/systems/beast-system.test.ts \
  tests/simulation/ai-quality-scorecard.test.ts \
  --testTimeout=60000 \
  --hookTimeout=60000
