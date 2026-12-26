---
paths:
  - "src/kernel/**"
  - "src/systems/**"
  - "src/core/**"
  - "src/engine/**"
  - "src/adapters/storage/**"
---

# Game Systems Rules

What to do, and what enforces it; the reasons and incidents are in `docs/rules-rationale/game-systems.md`. `CLAUDE.md`'s
Game System Rules apply in full (events vs state, the AI `isAtWar` check, every `UnitType` trainable). Narrower rules
split out of this file load for the files they govern; they are listed under this file in the `CLAUDE.md` Rules Index.

## Deterministic Simulation RNG (#1021)
- Never `Math.random()` in simulation code; only `src/adapters/audio/sfx.ts` (UI/audio) is exempt.
- New deterministic draws use **`createSimulationRng(state, key)`** (`src/kernel/simulation-rng.ts`). It reads
  `state.gameId` and `state.turn` itself. The key is `{ domain, actorId?, targetId?, eventId?, ordinal? }` with at least
  one optional field (a bare `{ domain }` does not compile). Use full entity ids (`unit.id`, `civId`, `mc.id`), never a
  substring or character code. Add `ordinal` when one domain draws more than once for the same actor/target/event in a
  turn, or the draws alias.
- Never hand-roll an LCG, seed from `turn` plus `charCodeAt(N)` of an id, or write a turn-keyed
  `createRng(\`...${state.turn}...\`)` seed without `gameId`. Enforced under `src/{systems,ai,core,engine}` by
  the `conquestoria/simulation-seeds` lint rule in CI and the edit hook. Older occurrences are listed
  by `path:line` in `.claude/rng-legacy-baseline.txt` (read its header). Exempt: `map-generator.ts` and
  `river-system.ts` (seeded from the campaign seed before `gameId` exists) and the canonical `deterministic-rng.ts`,
  `simulation-rng.ts` and `deterministic-hash.ts`.
- A seed string passed to a legacy espionage helper (`attemptInfiltration`, `attemptSweep`, `processInterrogation`,
  `processSpyTurn`, `createSpyFromUnit`) includes `${state.gameId ?? 'legacy'}` with `state.turn` (#1830).
- **String hashing comes only from `src/kernel/deterministic-hash.ts`** (#1234), one function per historical variant.
  Never add another hash loop, map one variant onto another, or change one in place. Enforced by
  `tests/kernel/deterministic-hash.test.ts` (goldens, delegating sites, loop guard; frozen
  `src/engine/persistence/migrations/steps/**` excluded).
- `createPlaythroughId` (`src/engine/setup/game-state.ts`, `Date.now()`-salted save-slot identity) and audio/UI randomness are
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

## Pointers to the narrower rules
- **Saves:** a persisted `GameState` shape change needs an ordered migration or a tested additive proof, and a field a
  load normalizer derives is also set at creation (`save-compatibility.md`).
- **Elimination:** `eliminateCivilization` is the single teardown, and every new `GameState` field is classified in
  `ELIMINATED_CIV_AREAS` (`civ-elimination.md`).
- **Spawns:** placed units go through `unit-spawn-placement.ts`; a new `createUnit` / `withNewOwner` caller fails the
  "unit placement" pin until reviewed (`spawn-occupancy.md`).
- **Movement:** `resolveUnitMoveIntent` / `executeValidatedUnitMove` only; UI highlights are advisory; failures return a
  structured reason; transported cargo is not an occupying map unit (`movement-actions.md`).
- **Cargo and based aircraft:** shared helpers only; `removeUnits` is the only way a unit leaves `GameState`; call
  `assertCargoReciprocity` / `assertAirBaseIntegrity` after a test that moves them (`transport-cargo.md`).
- **Turn order:** `ROUND_PHASES` is the contract (`round-phases.md`).

## Bilateral Diplomacy
Module layering is in `system-module-maps.md`; a read other domains need belongs in
`diplomacy-queries`. Major war and peace go only through `declareMajorWar` / `makeMajorPeace` and treaties through
`commitTreatyAgreement` (source rule); ending an overlord's war frees its vassals (#1054); count major wars with
`majorCivWarOpponentIds(atWarWith)`, never `atWarWith.length` (#1041). Full rules: `diplomacy-war.md`.

## Domination authority
- `domination-sovereignty.ts` and `victory-system.ts` are authoritative world queries: UI and AI consume observer-safe
  DTOs or doctrine and never import them. `victory-system.ts` never infers survival from `cities`/`units` rosters.
  Both are source rules.

### Catalog/runtime dependency boundary
- `city-building-catalog.ts` / `city-unit-catalog.ts` never import an espionage runtime module (`espionage-system.ts`
  or any `espionage-*` module): that would close an initialization cycle. Shared static facts go in a dependency-light
  leaf; the spy classifier is `spy-unit-types.ts`. Enforced by the source rule and `check-src-edit.sh`.

## AI Combat
- Barbarians are valid targets without a war check; every other target needs `isAtWar` first (`CLAUDE.md`).

## Beast units
- `beast_*` types are spawned only by `beast-system.ts`, owned by `'beasts'`, cost 0 and are deliberately not in
  `TRAINABLE_UNITS`; never add them to city production, AI training or `unlocksUnits`. Every other `UnitType` gates on a
  real `techRequired` id.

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

## Diplomacy Lifecycle
- A civ introduced mid-game (breakaway, rebellion statehood) gets a `diplomacy.relationships` entry with every existing
  civ, and every existing civ gets one with it.
- A removed civ (reabsorbed, eliminated) is scrubbed from every other civ's `relationships`, `atWarWith` and active
  treaties in the same operation.

## No Dead Return Fields
- A field a function's return type declares holds real data. Never return a placeholder (`0`, `null`, `''`) with a
  "computed elsewhere" comment: compute it or remove the field. Enforced by the source rule and `check-src-edit.sh`.

## Data-Driven Economy Upkeep (#1830)
- Never gate late-era upkeep on a hardcoded allowlist. `getBuildingUpkeep()` / `getUnitUpkeep()`
  (`src/systems/economy-system.ts`) derive advanced upkeep from unlock era (`TECH_TREE` era ≥
  `ECONOMY_RULES.advancedMinEra`) and combat production cost (≥ `advancedCombatUnitCostThreshold`), alongside the Era
  2-3 overrides and `isSpyUnitType()`. Enforced by the catalog sweep in `tests/systems/economy-system.test.ts`.
