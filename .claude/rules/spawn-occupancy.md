---
paths:
  - "src/domain/units/stranded-units.*.ts"
  - "src/domain/units/villages.commands.ts"
  - "tests/domain/units/spawn-placement.test.ts"
  - "src/domain/units/spawn-placement.queries.ts"
  - "src/systems/unit-production-completion.ts"
  - "src/domain/units/unit-creation.commands.ts"
  - "src/domain/civs/unit-ownership.queries.ts"
  - "src/domain/generals/great-general.queries.ts"
  - "tests/systems/unit-production-completion.test.ts"
  - "tests/application/architecture-boundaries.test.ts"
---

# Spawn Occupancy Rules

Split out of `game-systems.md` (#2005): where a unit may be placed when it is created, or changes owner where it stands.

## Placing a unit
- Code that adds a unit to the map outside city production (rebels, quest rewards, espionage, returning spies, world
  actors) uses `src/domain/units/spawn-placement.queries.ts` (`isLegalSpawnTile`, `filterLegalSpawnTiles`, `findLegalSpawnTile`,
  `findSpyReturnTile`). With no legal tile, spawn nothing: never stack with another owner or place on terrain the unit
  cannot enter. `stacking: 'empty-only'` also refuses the owner's own units; `'same-owner'` allows friendly stacking.
- City-produced map units use `findCityUnitSpawnTile` (#1724): centre first, then the six neighbours. When it returns
  `null`, create nothing and return an explicit outcome: production reports `no-legal-city-spawn-tile` without
  consuming an id, a Great General choice is forfeited under the no-capital anti-soft-lock contract (no credit), and an
  allied `free_unit` gift is skipped for that cadence. Air units are based, not placed.
- A unit that changes owner where it stands (`withNewOwner`) is placed too (#1698): `isUnitStranded` is the one test
  and `settleStrandedUnits` / `findStrandedUnitExit` the one exit (nearest legal tile within 3, else the capital;
  nothing is deleted). A transfer of many units settles every unit that changed hands and every unit left in the
  transferred city or territory.
- Enforced by the "unit placement" block in `architecture-boundaries.test.ts` (every `createUnit` and `withNewOwner`
  caller with its reason, so a new path fails until reviewed) and the `units-on-enterable-terrain` save invariant.
