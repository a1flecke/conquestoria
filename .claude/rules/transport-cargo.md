---
paths:
  - "src/domain/units/transport.*.ts"
  - "src/domain/units/air-base*.ts"
  - "src/domain/units/based-aircraft.*.ts"
  - "tests/domain/units/transport.test.ts"
  - "tests/domain/units/unit-removal.commands.test.ts"
  - "src/domain/units/unit-removal.commands.ts"
  - "src/systems/air-operations-system.ts"
  - "src/systems/airborne-system.ts"
  - "src/engine/persistence/migrations/steps/cargo-reciprocity.ts"
  - "tests/systems/cargo-reciprocity-invariant.test.ts"
  - "tests/systems/carrier-air-wing-*.test.ts"
  - "src/engine/state-invariants/entity-invariants.ts"
---

# Transport Cargo Rules

Split out of `game-systems.md` (#2005): naval cargo and based aircraft. Why two models: `docs/rules-rationale/game-systems.md` → "Transport Cargo".

## Shared helpers
- Load/unload rules, capacity, cargo position sync and destruction cascades live in shared system helpers, never in
  UI-only branches. Loading and unloading consume the land unit's action state, not the ship's.
- `removeUnits` (`unit-removal.commands.ts`, #1198) is the only way a unit leaves `GameState`; it removes cargo and based
  aircraft with their carrier.

## Two carriage models, kept separate on purpose (#1000)
- Naval cargo is a dual reference (`transport.cargoUnitIds` ⇔ `cargo.transportId`; `isNavalTransportUnit` is the one
  "is this a transport" definition). Aircraft are a single reference (`aircraft.airBase`; the roster is derived by
  `getAirBaseRoster`). Never unify them; the comparison table and reasons are in the rationale document.

## The reciprocity contract both must satisfy
- Call `assertCargoReciprocity` and `assertAirBaseIntegrity` (`src/engine/state-invariants/entity-invariants.ts`, re-exported by `tests/helpers/save-state-invariants.ts`) at the end of
  any test that loads or unloads cargo, moves a loaded hull, or rebases or destroys a carrier.
- Naval: both references agree, both endpoints live, same owner, cargo is a land non-transport unit aboard at most one
  ship, total `getUnitCargoSize` ≤ capacity, and cargo sits on the hull's tile. Air: the `airBase` host is a live city
  or carrier-capable hull of the same owner, on the aircraft's tile, and the roster fits `getAirBaseCapacity`.
- Whatever can lower a civilization's air capacity (a lapsed Air Force Command, an airfield that changes owner) ends with
  `fitAircraftToBases`: surplus aircraft move to a base with room, and only those without one are lost (#2310).
- `normalizeCargoReciprocity` (`src/engine/persistence/migrations/steps/cargo-reciprocity.ts`, `CORRUPTION_REPAIRS`) repairs
  hand-edited saves: a trimmed land rider becomes a free unit on its tile; a based aircraft whose base is gone is
  removed (matching `resolveAirBaseLoss`).
- A third carriage model uses a dual reference only if a hot path needs the back-pointer, adds its checks to the
  matching `assert*` / `normalize*`, and never goes into `resolveUnitMoveIntent` (carriage is not a walk).
