#!/usr/bin/env sh
set -eu

cd "$(dirname "$0")/.."

./scripts/run-with-mise.sh yarn vitest run \
  tests/systems/legendary-wonder-system.test.ts \
  tests/domain/production/legendary-wonders.catalog.test.ts \
  tests/systems/wonder-system.test.ts \
  tests/systems/village-system.test.ts \
  tests/systems/council-system.test.ts \
  tests/systems/playtest-fixes.test.ts \
  tests/adapters/ui/wonder-panel.test.ts \
  tests/adapters/ui/council-panel.test.ts \
  tests/adapters/ui/legendary-wonder-notifications.test.ts \
  tests/systems/barbarian-system.test.ts \
  tests/engine/ai/basic-ai.test.ts \
  tests/engine/turn/turn-manager.test.ts \
  tests/adapters/storage/save-persistence.test.ts
