---
trigger: glob
globs: "**/src/systems/**, **/src/core/**, **/src/ai/**, **/src/storage/**, **/tests/simulation/**"
description: "Canonical Conquestoria gameplay systems, invariants, AI, movement, balance, and storage rules."
---

Before editing gameplay systems, core turn flow, AI, or storage files, read the matching canonical rules in `.claude/rules/`:
- Always for `src/systems/**`, `src/core/**`, `src/ai/**`, `src/storage/**`:
  - `.claude/rules/game-systems.md`
  - `.claude/rules/invariants.md`
- For `src/storage/**`, `src/core/game-state.ts`, or anything that adds or changes a persisted `GameState` field:
  - `.claude/rules/save-compatibility.md`
- For start placement, start style, the turn-1 homeland choice, or geographic map data (`start-*`, `homeland-*`, `geo-*`, `map-generator.ts`):
  - `.claude/rules/start-placement.md`
- For `diplomacy-*`, `faction-*` or `trade-*` modules (which module owns what, and their layering):
  - `.claude/rules/system-module-maps.md`
- For war and peace transitions, vassalage, or anything reading `atWarWith`:
  - `.claude/rules/diplomacy-war.md`
- For code that creates a unit on the map or changes a unit's owner where it stands:
  - `.claude/rules/spawn-occupancy.md`
- For naval cargo, carriers or based aircraft:
  - `.claude/rules/transport-cargo.md`
- For civilization elimination, or a new persisted `GameState` field:
  - `.claude/rules/civ-elimination.md`
- For `src/core/round-phases/**` or `src/core/turn-manager.ts`:
  - `.claude/rules/round-phases.md`
- For `src/systems/**` or `src/core/**`:
  - `.claude/rules/strategy-game-mechanics.md`
  - `.claude/rules/action-contracts.md` (also applies to `src/ai/**`)
- For unit movement files (`unit-movement-*.ts`, `unit-system.ts`, `unit-low-level-move.ts`, `unit-lifecycle.ts`):
  - `.claude/rules/movement-actions.md`
- For `src/ai/**`, `src/core/**`, or `tests/simulation/**`:
  - `.claude/rules/ai-simulation.md`
- For turn orchestration, pathfinding, movement cost/legality, fog, elimination, AI schedulers, or `src/storage/**`:
  - `.claude/rules/performance-budgets.md`
- For balance, read the subsystem file that matches what you are changing (each file's `paths:` frontmatter lists the files it governs):
  - `.claude/rules/balance-wonders-and-projects.md` — wonder and national-project yields, discounts, new content
  - `.claude/rules/balance-movement.md` — movement bonus stacking
  - `.claude/rules/balance-city-assault.md` — city attack, siege, bombardment, capture
  - `.claude/rules/balance-unrest-and-governance.md` — happiness, unrest relief, governance, governors
  - `.claude/rules/balance-logistics.md` — passage, supply, naval endurance, air readiness
  - `.claude/rules/balance-minor-civ-economy.md` — city-state economy
  - `.claude/rules/balance-city-state-graduation.md` — city-state graduation
  - `.claude/rules/balance-production.md` — production overflow and production cost context
  - `.claude/rules/balance-great-general-specialties.md` — Great General specialties
  - `.claude/rules/balance-pacing-and-tech.md` — pacing gates and tech effects
- For content, wonders, tech/building/unit descriptions, or Great Generals:
  - `.claude/rules/wonder-content.md`
  - `.claude/rules/content-description-honesty.md`
  - `.claude/rules/great-general-content.md`
