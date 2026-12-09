---
paths:
  - "src/systems/**"
  - "src/core/**"
  - "src/ai/**"
  - "src/storage/**"
---

# Game Systems Rules

What to do, and what enforces it. Why each rule exists, and the incidents behind it:
`docs/rules-rationale/game-systems.md`. Narrower rules split out of this file (#2005), each loading for the files it
governs: `save-compatibility.md` (saves, migrations, game creation), `start-placement.md` (start quality, homelands,
geographic map data), `system-module-maps.md` (diplomacy, faction and trade module layering) and `service-worker.md`.

## Deterministic Simulation RNG (#1021)
- Never `Math.random()` in simulation code; only `src/audio/sfx.ts` (UI/audio) is exempt.
- New deterministic draws use **`createSimulationRng(state, key)`** (`src/systems/simulation-rng.ts`). It reads
  `state.gameId` and `state.turn` itself. The key is `{ domain, actorId?, targetId?, eventId?, ordinal? }` with at least
  one optional field (a bare `{ domain }` does not compile). Use full entity ids (`unit.id`, `civId`, `mc.id`), never a
  substring or character code. Add `ordinal` when one domain draws more than once for the same actor/target/event in a
  turn, or the draws alias.
- Never hand-roll an LCG, seed from `turn` plus `charCodeAt(N)` of an id, or write a turn-keyed
  `createRng(\`...${state.turn}...\`)` seed without `gameId`. Enforced under `src/systems`, `src/ai`, `src/core` by
  `scripts/check-src-rule-violations.sh` (mirrored in `.claude/hooks/check-src-edit.sh`); older occurrences are listed
  by `path:line` in `.claude/rng-legacy-baseline.txt` (read its header). Exempt: `map-generator.ts` and
  `river-system.ts` (seeded from the campaign seed before `gameId` exists) and the canonical `seeded-lcg.ts`,
  `simulation-rng.ts` and `deterministic-hash.ts`.
- A seed string passed to a legacy espionage helper (`attemptInfiltration`, `attemptSweep`, `processInterrogation`,
  `processSpyTurn`, `createSpyFromUnit`) includes `${state.gameId ?? 'legacy'}` with `state.turn` (#1830).
- **String hashing comes only from `src/systems/deterministic-hash.ts`** (#1234), one function per historical variant.
  Never add another hash loop, map one variant onto another, or change one in place. Enforced by
  `tests/systems/deterministic-hash.test.ts` (goldens, delegating sites, new-loop guard; `src/storage/migrations/steps/**`
  is frozen history and excluded).
- `createPlaythroughId` (`src/core/game-state.ts`, `Date.now()`-salted save-slot identity) and audio/UI randomness are
  not simulation state; never conflate either with simulation RNG.
- The same explicit seed reaches the same `gameId` and identical outcomes; different seeds diverge.

## Deterministic Simulation Contract (#1004)

Four clauses, each with a regression in the intensive selection (`tests/app/simulation-determinism.test.ts`,
`determinism-guard.test.ts`, `simulation-rng*.test.ts`):

1. Same seed and commands ⇒ equivalent whole state; different seeds diverge.
2. N rounds → save → load → M rounds ⇒ the same state as an uninterrupted N+M run.
3. The AI makes the same decisions (`traces`) and reaches the same state, in-process and across save/reload
   (`opponentAI` is persisted).
4. Drawing more or less in one `createSimulationRng` domain never shifts another domain's output.

- Compare simulation states only with `assertSimulationEquivalent` / `firstSimulationDivergence`
  (`tests/helpers/deterministic-state.ts`). Never hand-roll a `JSON.stringify` comparison, and never add an exclusion
  to the helper to make a test pass: a divergence is a bug to investigate.
- Heavy whole-simulation determinism tests go in `SLOW_TEST_FILES` (`scripts/run-tests-by-local-tier.sh`) with a
  headroom-sized timeout, and in exactly one CI shard.

## Save compatibility

A persisted `GameState` shape change needs an ordered migration or a tested proof that it is additive, and a field a
load normalizer derives is also set at creation. Enforced by `save-persisted-shape-ratchet.test.ts`,
`save-compat-coverage.test.ts` and `new-game-completeness.test.ts`. Full rules, including the load-time territory
(#1092) and pirate-intel (#1099) contracts: `.claude/rules/save-compatibility.md` (loads for `src/storage/**`,
`src/core/game-state.ts` and the storage tests).

## State Mutations Must Match Events
- If you emit an event (e.g. `city:unit-trained`), the state mutation it announces (creating the unit, adding it to
  arrays) happens in the same block.
- Events are notifications for UI and logging; they never trigger state changes.

## Bilateral Diplomacy

Module ownership and layering for `diplomacy-*`, `faction-*` and `trade-*`: `.claude/rules/system-module-maps.md`
(enforced by `tests/app/architecture-boundaries.test.ts` and `tests/app/architecture/rules.ts`). A read other domains
need belongs in `diplomacy-queries`.

### Major-war state is bilateral by construction (#995)
- Major↔major war and peace go only through `declareMajorWar(state, a, b, bus?)` / `makeMajorPeace(state, a, b, bus?)`
  (`diplomacy-war.ts`, re-exported by the `diplomacy-system.ts` barrel). They write both `atWarWith` arrays and dedupe.
  The single-side `declareWar()` / `makePeace()` are module-internal: the source rule blocks a new caller outside
  `diplomacy-war.ts`, and `architecture-boundaries.test.ts` pins the barrel's import list. The minor-civ war paths
  (`minor-civ-actions.ts`, `minor-civ-coalition-system.ts`) are the only sanctioned external callers.
- Call `assertBilateralWar(state)` (`tests/helpers/save-state-invariants.ts`) at the end of any test that drives
  diplomacy transitions.
- `normalizeBilateralWar` (`CORRUPTION_REPAIRS`, `src/storage/migrations/steps/bilateral-war.ts`) repairs malformed
  saves and must stay a no-op on any save the game wrote.

### An overlord controls its vassals' war *and* peace (#1054)
- Every path that ends a war on an overlord's behalf frees that overlord's vassals from the same war in the same
  transition. `getActiveVassalIds(state, overlordId)` (`diplomacy-vassal-rules.ts`) is the one definition of whom a
  peace speaks for; vassalage is depth 1, never recursive.
- Joining: `applyVassalageWarConsequences` drags each vassal into the overlord's wars, building the bloc × bloc cross
  product. Major peace: `makeMajorPeace` clears `warBlocMembers(a) × warBlocMembers(b)`, not just the principal pair.
  Minor peace: `setMinorCivWarState(..., atWar: false)` frees the major's vassals from that city-state war.
- Reconciliation is scoped to the peace pair: a vassal's war with a third party stays. Each freed vassal gets
  `diplomacy:vassal-auto-peace` through `routeVassalAutoPeace` (never resolves a discovery-gated name).
- A released ex-vassal (`vassalage.overlord === null`) keeps its inherited wars; that is pinned, not a bug.
- The exit runs on the peace transition, not as a per-turn sweep, and needs no save-shape change.

### `atWarWith` also carries minor-civ war ids
- A major civ's `diplomacy.atWarWith` also holds city-state (`mc-…`) war ids, never barbarians, pirates or rebels.
  Anything that means "how many major wars / empires" (war weariness, guidance copy, hot-seat enemy list, AI war-count
  scoring) reads `majorCivWarOpponentIds(atWarWith)` (`src/core/owner-kind.ts`), never `atWarWith.length` (#1041). A
  specific `atWarWith.includes(id)` check is fine.

## Domination authority
- `domination-sovereignty.ts` and `victory-system.ts` are authoritative world queries. UI and AI code consume
  observer-safe presentation/knowledge DTOs or doctrine and never import either module.
- `victory-system.ts` uses canonical sovereignty facts and never infers survival from civilization `cities` or `units`
  rosters. Both rules are enforced by the source rule and `check-src-edit.sh`.

### Catalog/runtime dependency boundary
- `city-building-catalog.ts` / `city-unit-catalog.ts` never import an espionage runtime module (`espionage-system.ts`
  or any `espionage-*` module): that would close an initialization cycle. Shared static facts go in a dependency-light
  leaf; the spy classifier is `spy-unit-types.ts`. Enforced by the source rule and `check-src-edit.sh`.

## AI Combat
- AI checks `isAtWar(civDiplomacy, targetOwner)` before attacking non-barbarian units.
- Barbarians are always valid targets without a war check.

## Unit Types
- Every `UnitType` in `types.ts` has an entry in `TRAINABLE_UNITS`.
- Gate advanced units with `techRequired` naming a real tech id from `tech-definitions.ts`.
- **Exception, beast units:** `beast_*` unit types are spawned only by `beast-system.ts`, owned by `'beasts'`, have
  `productionCost: 0` and are deliberately not in `TRAINABLE_UNITS`. Never add them to city production, AI training or
  tech `unlocksUnits`.

## Production Bonuses
- Civ production bonuses are applied inside `getProductionCostForItem` (`src/systems/city-production-cost.ts`) from
  `bonusEffect` on the canonical `ProductionCostContext`. Price an item through `buildProductionCostContext` and the
  bonus is included (see "Production Cost Context" in `.claude/rules/balance-production.md`).
- The bonus comes from `getCivDefinition(civ.civType).bonusEffect`.

## Immutable Turn Processing
- Systems that process a turn return a new `GameState`; never write `state.cities[id] = …`, `state.units[id] = …`,
  `state.civilizations[id] = …` or nested fields. Enforced by the source rule and `check-src-edit.sh`.
- Spread-copy (`{ ...state, cities: { ...state.cities, [id]: { ...city, field } } }`); chain updates by threading
  `let nextState = state;`. Spawn helpers return the new `units` map.
- **The phase order is a contract (#1239, #1240).** `ROUND_PHASES` (`src/core/round-phases/index.ts`) is the only
  place it is written. A new phase is one module named for its id, one `RoundPhaseId`, one `ROUND_PHASES` entry and the
  order literals in `tests/core/round-phase-order.test.ts`. No phase imports another; a value that crosses phases goes
  through `RoundPhaseContext` with one writer (listed in `round-phases/types.ts`); only the prelude clones the whole
  state. Change an order literal only in the PR that changes the behaviour, and say why. Regenerate the state digests
  (`UPDATE_1239_REFERENCE=1`) only for an intended behaviour change, never to make a refactor pass. Shape pinned by
  `tests/core/round-phases-structure.test.ts`.

## Diplomacy Lifecycle
- A civ introduced mid-game (breakaway, rebellion statehood) gets a `diplomacy.relationships` entry with every existing
  civ, and every existing civ gets one with it.
- A removed civ (reabsorbed, eliminated) is scrubbed from every other civ's `relationships`, `atWarWith` and active
  treaties in the same operation.

### Elimination must be complete across every subsystem (#1001)
- Once `civ.isEliminated`, the civ has no live owned entity and no active obligation anywhere in `GameState`.
  `eliminateCivilization` (`src/systems/civilization-elimination-system.ts`) is the single teardown.
- A new persisted `GameState` field does not compile until it is classified in `ELIMINATED_CIV_AREAS`
  (`tests/helpers/eliminated-civ-areas.ts`) as `teardown`, `historical` or `structural`;
  `eliminated-civ-invariant.test.ts` checks every `teardown` area is scrubbed and every `historical` record survives.
- Call `assertEliminatedCivHasNoLiveEntities` after any test that eliminates a civ.
- Historical records (`discoveredWonders`, `wonderDiscoverers`, `completedLegendaryWonders`, `legendaryWonderHistory`,
  `generatedGenerals`, a founded `religions` entry, `hotSeat` seat config, `notificationLog`) are kept, never deleted.
- Per-turn and per-load loops over `state.civilizations` skip eliminated civs. The one tolerated exception is the empty
  `createEmptyAutonomyCivState()` shell from the `autonomy-network` normalizer.

## No Dead Return Fields
- A field a function's return type declares holds real data. Never return a placeholder (`0`, `null`, `''`) with a
  "computed elsewhere" comment: compute it or remove the field. Enforced by the source rule and `check-src-edit.sh`.

## Spawn Occupancy
- Code that adds a unit to the map outside city production (rebels, quest rewards, espionage, returning spies, world
  actors) uses `src/systems/unit-spawn-placement.ts` (`isLegalSpawnTile`, `filterLegalSpawnTiles`, `findLegalSpawnTile`,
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

## Movement Validation
- Movement execution validates the destination in the shared movement system before mutating state; UI highlights are
  advisory, never the only blocker. Failures return a structured reason.
- Transported cargo is not an occupying map unit: it contributes no visibility, unmoved-unit or order prompts.
- `resolveUnitMoveIntent` / `validateUnitMove` (`unit-movement-validation.ts`) are the omniscient legality check;
  `executeValidatedUnitMove` (`unit-movement-system.ts`) executes. `getMovementBlockerReason`
  (`unit-movement-explainer.ts`, imported directly, never via `unit-system`) resolves then redacts; it is never a second
  legality implementation. `unit-system.ts` is a shrink-only facade nothing imports: import the owning module. Details:
  `.claude/rules/movement-actions.md`.

## Transport Cargo
- Load/unload rules, capacity, cargo position sync and destruction cascades live in shared system helpers, never in
  UI-only branches. Loading and unloading consume the land unit's action state, not the ship's.
- `removeUnits` (`unit-removal-system.ts`, #1198) is the only way a unit leaves `GameState`; it removes cargo and based
  aircraft with their carrier.

### Two carriage models, kept separate on purpose (#1000)
- Naval cargo is a dual reference (`transport.cargoUnitIds` ⇔ `cargo.transportId`; `isNavalTransportUnit` is the one
  "is this a transport" definition). Aircraft are a single reference (`aircraft.airBase`; the roster is derived by
  `getAirBaseRoster`). Never unify them; the comparison table and reasons are in the rationale document.

### The reciprocity contract both must satisfy
- Call `assertCargoReciprocity` and `assertAirBaseIntegrity` (`tests/helpers/save-state-invariants.ts`) at the end of
  any test that loads or unloads cargo, moves a loaded hull, or rebases or destroys a carrier.
- Naval: both references agree, both endpoints live, same owner, cargo is a land non-transport unit aboard at most one
  ship, total `getUnitCargoSize` ≤ capacity, and cargo sits on the hull's tile. Air: the `airBase` host is a live city
  or carrier-capable hull of the same owner, on the aircraft's tile, and the roster fits `getAirBaseCapacity`.
- `normalizeCargoReciprocity` (`src/storage/migrations/steps/cargo-reciprocity.ts`, `CORRUPTION_REPAIRS`) repairs
  hand-edited saves: a trimmed land rider becomes a free unit on its tile; a based aircraft whose base is gone is
  removed (matching `resolveAirBaseLoss`).
- A third carriage model uses a dual reference only if a hot path needs the back-pointer, adds its checks to the
  matching `assert*` / `normalize*`, and never goes into `resolveUnitMoveIntent` (carriage is not a walk).

## Data-Driven Economy Upkeep (#1830)
- Never gate late-era upkeep on a hardcoded allowlist. `getBuildingUpkeep()` / `getUnitUpkeep()`
  (`src/systems/economy-system.ts`) derive advanced upkeep from unlock era (`TECH_TREE` era ≥
  `ECONOMY_RULES.advancedMinEra`) and combat production cost (≥ `advancedCombatUnitCostThreshold`), alongside the Era
  2-3 overrides and `isSpyUnitType()`. Enforced by the catalog sweep in `tests/systems/economy-system.test.ts`.
