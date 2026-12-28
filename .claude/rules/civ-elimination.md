---
paths:
  - "src/systems/civilization-elimination-system.ts"
  - "src/engine/state-invariants/eliminated-civ-areas.ts"
  - "tests/systems/eliminated-civ-invariant.test.ts"
  - "tests/systems/civilization-elimination-system.test.ts"
---

# Civilization Elimination Rules

Split out of `game-systems.md` (#2005). A new persisted `GameState` field does not compile until it is classified in `ELIMINATED_CIV_AREAS`, which is what leads an edit elsewhere here.

## Elimination must be complete across every subsystem (#1001)
- Once `civ.isEliminated`, the civ has no live owned entity and no active obligation anywhere in `GameState`.
  `eliminateCivilization` (`src/systems/civilization-elimination-system.ts`) is the single teardown.
- A new persisted `GameState` field does not compile until it is classified in `ELIMINATED_CIV_AREAS`
  (`src/engine/state-invariants/eliminated-civ-areas.ts`) as `teardown`, `historical` or `structural`;
  `eliminated-civ-invariant.test.ts` checks every `teardown` area is scrubbed and every `historical` record survives.
- Call `assertEliminatedCivHasNoLiveEntities` after any test that eliminates a civ.
- End a dead supplier's routes through `endTradeRoutesForEliminatedPartner`. `resource-shipments.test.ts` checks that
  empty traders are released and a surviving buyer's paid stock returns home.
- Historical records (`discoveredWonders`, `wonderDiscoverers`, `completedLegendaryWonders`, `legendaryWonderHistory`,
  `generatedGenerals`, a founded `religions` entry, `hotSeat` seat config, `notificationLog`) are kept, never deleted.
- Per-turn and per-load loops over `state.civilizations` skip eliminated civs. The one tolerated exception is the empty
  `createEmptyAutonomyCivState()` shell from the `autonomy-network` normalizer.
