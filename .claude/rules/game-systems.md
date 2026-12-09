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
geographic map data), `system-module-maps.md` (diplomacy, faction and trade module layering), `diplomacy-war.md`,
`spawn-occupancy.md`, `transport-cargo.md`, `civ-elimination.md`, `round-phases.md` and `service-worker.md`.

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
- Major↔major war and peace go only through `declareMajorWar` / `makeMajorPeace` (`diplomacy-war.ts`); a treaty is
  signed by both sides (`commitTreatyAgreement`). The source rule and `check-src-edit.sh` block a new single-side
  `declareWar()` / `makePeace()` / `signTreaty()` caller.
- Every path that ends a war on an overlord's behalf frees that overlord's vassals from the same war (#1054).
- A major civ's `atWarWith` also holds city-state (`mc-…`) ids: "how many major wars / empires" reads
  `majorCivWarOpponentIds(atWarWith)` (`src/core/owner-kind.ts`), never `atWarWith.length` (#1041).
- Full rules: `.claude/rules/diplomacy-war.md` (loads for `diplomacy-*`, the minor-civ war paths and their tests).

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
- The order of `processTurn`'s phases is a contract written only in `ROUND_PHASES`
  (`src/core/round-phases/index.ts`), pinned by `tests/core/round-phase-order.test.ts`. Full rules:
  `.claude/rules/round-phases.md`.

## Diplomacy Lifecycle
- A civ introduced mid-game (breakaway, rebellion statehood) gets a `diplomacy.relationships` entry with every existing
  civ, and every existing civ gets one with it.
- A removed civ (reabsorbed, eliminated) is scrubbed from every other civ's `relationships`, `atWarWith` and active
  treaties in the same operation.

### Elimination must be complete across every subsystem (#1001)
- An eliminated civ keeps no live entity or obligation; `eliminateCivilization` is the single teardown and every new
  `GameState` field must be classified in `ELIMINATED_CIV_AREAS` (a compile error until it is). Full rules:
  `.claude/rules/civ-elimination.md`.

## No Dead Return Fields
- A field a function's return type declares holds real data. Never return a placeholder (`0`, `null`, `''`) with a
  "computed elsewhere" comment: compute it or remove the field. Enforced by the source rule and `check-src-edit.sh`.

## Spawn Occupancy
- Never stack a placed unit with another owner's unit or put it on terrain it cannot enter; with no legal tile, place
  nothing. Spawns go through `src/systems/unit-spawn-placement.ts`. A new `createUnit` or `withNewOwner` caller fails
  the "unit placement" block in `architecture-boundaries.test.ts` until it is reviewed. Full rules:
  `.claude/rules/spawn-occupancy.md`.

## Movement Validation
- Movement execution validates the destination in the shared movement system before mutating state; UI highlights are
  advisory, never the only blocker. Failures return a structured reason.
- Transported cargo is not an occupying map unit: it contributes no visibility, unmoved-unit or order prompts.
- `resolveUnitMoveIntent` is the one legality check, `executeValidatedUnitMove` the one executor, and
  `unit-system.ts` a facade nothing imports. Full rules: `.claude/rules/movement-actions.md`.

## Transport Cargo
- Cargo and based aircraft rules live in shared helpers, never in UI branches; `removeUnits` (`unit-removal-system.ts`)
  is the only way a unit leaves `GameState`. Call `assertCargoReciprocity` / `assertAirBaseIntegrity` after a test that
  moves cargo or carriers. Full rules, including the two carriage models: `.claude/rules/transport-cargo.md`.

## Data-Driven Economy Upkeep (#1830)
- Never gate late-era upkeep on a hardcoded allowlist. `getBuildingUpkeep()` / `getUnitUpkeep()`
  (`src/systems/economy-system.ts`) derive advanced upkeep from unlock era (`TECH_TREE` era ≥
  `ECONOMY_RULES.advancedMinEra`) and combat production cost (≥ `advancedCombatUnitCostThreshold`), alongside the Era
  2-3 overrides and `isSpyUnitType()`. Enforced by the catalog sweep in `tests/systems/economy-system.test.ts`.
