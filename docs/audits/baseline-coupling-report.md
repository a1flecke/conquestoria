# Baseline Coupling Report (Milestone 0 · Epic #2452)

Historical Milestone 0 baseline snapshot closing [M0.2 (#2454)](https://github.com/a1flecke/conquestoria/issues/2454) under [Epic #2452](https://github.com/a1flecke/conquestoria/issues/2452) after integrated [M0.1 (#2453)](https://github.com/a1flecke/conquestoria/issues/2453) (PRs [#2504](https://github.com/a1flecke/conquestoria/pull/2504), [#2534](https://github.com/a1flecke/conquestoria/pull/2534), [#2587](https://github.com/a1flecke/conquestoria/pull/2587)). Audit-only — zero gameplay or save-format changes.

> **Historical baseline policy (#2004):** This document records the immutable Milestone 0 baseline measured at source SHA `597229a54bcfc424c50502cafe08faaa135d794d`. Later milestones (M1–M5) compare fresh `./scripts/run-with-mise.sh yarn audit:simulation-roots --summary` measurements against these pinned tables rather than overwriting this snapshot.

---

## 1. Pinned Baseline, Commands & Replay Fingerprints

- **Pinned M0.1 integrated source SHA:** `597229a54bcfc424c50502cafe08faaa135d794d`
- **Reproducible inventory commands:**
  - Full machine-readable JSON: `./scripts/run-with-mise.sh yarn audit:simulation-roots`
  - Comparable summary JSON: `./scripts/run-with-mise.sh yarn audit:simulation-roots --summary`
- **Coverage anchor commands:**
  - `./scripts/dev.sh test tests/scripts/immutable-state-ratchet.test.ts tests/engine/turn/round-phase-order.test.ts tests/engine/ai/ai-perception.test.ts`
  - `./scripts/run-with-mise.sh yarn test:intensive-simulations tests/app/simulation-determinism.test.ts`

### Root Entry Measurements (Counting Rule from M0.1)

| Root file | Lines | Direct write candidates |
| --- | ---: | ---: |
| `src/main.ts` | 143 | 0 |
| `src/application/bootstrap.ts` | 879 | 0 |
| `src/engine/turn/turn-manager.ts` | 20 | 0 |
| `src/engine/turn/round-phases/index.ts` | 72 | 0 |

### Existing Replay Fingerprints

Pinned in [round-phase-golden.json](../../tests/core/fixtures/round-phase-golden.json) and asserted by [round-phase-order.test.ts](../../tests/engine/turn/round-phase-order.test.ts):

| Turn | Whole-state digest (`__whole`) | Events digest | Phase trace digest |
| ---: | --- | --- | --- |
| 1 | `dc420c1ad346` | `53c13c7332e5` | `134d5b5add2b` |
| 2 | `fb38138cb9fd` | `c67872c66093` | `6044b9070263` |
| 3 | `71d1c07731d0` | `fe2300b93c09` | `6044b9070263` |

Additional determinism anchors:
- `tests/app/determinism-guard.test.ts` (20-round byte-identical replay from cloned start)
- `tests/app/simulation-determinism.test.ts` (same-seed equivalence, save/load split at round 10+6, AI decision determinism, and `createSimulationRng` domain-stream independence)
- `tests/engine/ai/ai-perception.test.ts` (fog-safe AI perception and visibility filtering)

### Zero-Count Categories (Explicitly Verified at `597229a54bcfc424c50502cafe08faaa135d794d`)

| Zero-count category | Count | Verification evidence |
| --- | ---: | --- |
| `root-direct-writes` | 0 | All 4 entry roots (`main.ts`, `bootstrap.ts`, `turn-manager.ts`, `round-phases/index.ts`) emit 0 direct writes |
| `ui-renderer-controller-published-writes` | 0 | `direct-write`/`mutator-call` in `root`, `controllers`, `ui`, `renderer` have 0 `published-state-write` rows (only 6 owned-draft `.sort()` copies in presentation/view-models) |
| `simulation-math-random` | 0 | Zero `Math.random()` calls anywhere in `src/` (enforced by `scripts/check-src-rule-violations.sh --all`) |
| `core-state-map-set-fields` | 0 | Zero `new Map` or `new Set` persisted inside `GameState` (`src/core/`); `Map`/`Set` appear only as transient locals in migrations/systems |
| `machine-local-asset-paths` | 0 | `git grep -E "/Users/|/home/|C:\\\\|file://" src/ public/ scripts/` returned 0 matches |

---

## 2. M0.1 Inventory Reconciliation (5,919 / 5,919 Rows — Zero Silent Exclusions)

Every `(category, disposition)` bucket emitted by `./scripts/run-with-mise.sh yarn audit:simulation-roots` at `597229a54bcfc424c50502cafe08faaa135d794d` is classified below with its verified guard/bypass evidence, affected actors, linked work/tests, and owning Epic `#2452` issue.

<!-- M0_RECONCILIATION_START -->
| Category | Disposition | Count | Primary areas | Verified guard / bypass evidence | Affected actors | Linked work & tests | Planned fix issue |
| --- | --- | ---: | --- | --- | --- | --- | --- |
| `direct-write` | `owned-draft-write` | 258 | `systems`, `persistence`, `engine`, `round-phases` | Writes land on `draftOf`/`workingStateOf`/fresh spread locals; no published-state mutation | All | `#1976`, `tests/scripts/immutable-state-ratchet.test.ts` | M2.1 (`#2460`) / M2.7 (`#2467`) |
| `direct-write` | `published-state-write` | 2 | `systems` | `src/systems/legendary-wonder-system.ts:536,552` (`seedCityLegendaryWonderProjects`) mutates `projects: LegendaryWonderProjectTable` (caller-owned by comment, not typed `Draft`/`WorkingState`) | Human, AI Major | `#1976`, `tests/systems/legendary-wonder-system.test.ts` | M2.5 (`#2465`) / M2.7 (`#2467`) |
| `direct-write` | `unresolved` | 52 | `systems`, `persistence`, `ai`, `round-phases` | Writes through shallow-spread nested properties or nullish fallbacks; require ownership narrowing during command extraction | All | `#1976`, `#2358` | M2.1–M2.7 (`#2460`–`#2467`) |
| `dynamic-call` | `unresolved` | 183 | `controllers`, `systems`, `round-phases`, `ai`, `turn-engine` | Callback ports (`phase.run`, `phases.*`, `bus.emit`, `commitTo`, controller deps) passing state models across runtime boundaries | All | `#2056`, `#2358`, `tests/application/game-session.test.ts` | M2.1 (`#2460`) / M2.7 (`#2467`) |
| `modifier-factor` | `target-factor-literal` | 295 | `systems`, `ai`, `domain`, `controllers` | Target literals (`0.6`, `0.75`, `0.9`, `1.1`, `1.25`) across combat, unrest, naval endurance, siege, economy, and AI scoring; verified no single shared city-yield breakdown | Human, AI Major, Minor, World | `#2308`, `#2312`, `tests/systems/combat-system.test.ts` | M4.1 (`#2474`) / M4.2 (`#2475`) |
| `modifier-factor` | `yield-or-combat-multiplier` | 184 | `systems`, `ai`, `domain` | Named fractional combat/yield multipliers (`multiplier`, `bonus`, `penalty`, `discount`) split between resolver, AI estimators, and forecast helpers | Human, AI Major, World | `tests/application/battle-forecast-boundary.test.ts` | M4.1 (`#2474`) / M4.2 (`#2475`) |
| `mutator-call` | `owned-draft-write` | 138 | `systems`, `ai`, `persistence`, `domain`, `renderer`, `ui`, `controllers` | `Array`/`Map`/`Set`/`Object.assign` mutators on locally allocated copies (`[...x].sort()`, fresh arrays, setup tables); zero published-state mutators | All | `#1976`, `tests/scripts/immutable-state-ratchet.test.ts` | M2.7 (`#2467`) |
| `ownership-transfer` | `ownership-transfer` | 11 | `systems` | All 11 callers route unit re-ownership through `withNewOwner` (`air-base-loss`, `breakaway`, `combat-reward`, `minor-civ-graduation-conversion`, `minor-civ-system`) | Human, AI Major, Minor | `tests/systems/unit-spawn-placement.test.ts` | M4.4 (`#2477`) |
| `privileged-read` | `guarded-read` | 267 | `ai`, `ui`, `renderer` | Reads inside functions invoking `src/domain/visibility/**` guards (`perceiveLocally`, `getVisibleUnitsForPlayer`, `canInspectCityForViewer`, `isVisible`, `hasMetCivilization`, etc.) | Human, AI Major | `#2450`, `tests/engine/ai/ai-perception.test.ts`, viewer-safety tests | M3.1–M3.6 (`#2468`–`#2473`) |
| `privileged-read` | `unguarded-privileged-read` | 972 | `ai`, `ui`, `renderer` | Direct property reads on raw `GameState`/`Civilization`/`HexTile` in functions without a local visibility guard (many rely on upstream caller filtering or expose raw tables to panels/renderers) | Human, AI Major | `tests/application/controllers/*viewer-safety*.test.ts` | M3.1–M3.6 (`#2468`–`#2473`) |
| `raw-state-receiver` | `closure-capture` | 390 | `ai`, `ui`, `renderer` | Nested lambdas/callbacks capturing outer `GameState` in UI panels, renderer loops, and AI evaluators | Human, AI Major | `#2056`, `tests/application/controllers/turn-flow-veil-teardown.test.ts` | M3.4–M3.6 (`#2471`–`#2473`) |
| `raw-state-receiver` | `direct-param` | 491 | `ai`, `ui`, `renderer` | Functions directly accepting raw `GameState` (38 UI files, 11 renderer files, AI evaluators) instead of projected `PlayerView` | Human, AI Major | `#2056`, `tests/engine/ai/ai-perception.test.ts` | M3.1–M3.6 (`#2468`–`#2473`) |
| `raw-state-receiver` | `props-or-port` | 113 | `ai`, `ui`, `renderer` | Functions receiving `GameState` via props, context records, or `getState: () => GameState` ports | Human, AI Major | `tests/application/game-session.test.ts` | M3.4–M3.6 (`#2471`–`#2473`) |
| `replacement` | `replacement-state-creation` | 1329 | `systems`, `persistence`, `round-phases`, `engine`, `domain`, `controllers` | Immutable outer spread replacements (`{ ...state, ... }`, `{ ...unit, ... }`, `{ ...city, ... }`, `{ ...civ, ... }`) | All | `#2358`, `tests/scripts/immutable-state-ratchet.test.ts` | M2.1–M2.7 (`#2460`–`#2467`) |
| `rng-draw` | `keyed-simulation-rng` | 125 | `systems`, `round-phases`, `ai`, `domain` | Draws from `createSimulationRng`/`createStableIdentityRng`/`weightedPick`; pure keyed streams independent of draw order | All | `#982`, `tests/kernel/simulation-rng-migration-982.test.ts` | M1.2 (`#2456`) |
| `rng-draw` | `unkeyed-prng` | 1 | `domain` | Direct draw from an unkeyed PRNG stream (`createRng`/`seededLcg`/`lehmerRng` caller) | Worldgen / Setup | `tests/app/simulation-determinism.test.ts` | M1.2 (`#2456`) |
| `rng-factory` | `ambient-random-or-clock` | 25 | `renderer` (12), `ui` (6), `engine` setup (3), `storage` (2), `controllers` (2) | `performance.now()` animation/render-loop clocks and `Date.now()` UI/save/playthrough timestamps; 0 simulation-logic clocks | Human (presentation/storage) | `tests/app/determinism-guard.test.ts` | M1.2 (`#2456`) / M5.4 (`#2484`) |
| `rng-factory` | `keyed-simulation-rng` | 39 | `systems`, `round-phases`, `ai` | Keyed `createSimulationRng`/`createStableIdentityRng` factories keyed by `(gameId, turn, domain, actorId/targetId/eventId/ordinal)` | All | `tests/kernel/simulation-rng.test.ts` | M1.2 (`#2456`) |
| `rng-factory` | `unkeyed-prng` | 50 | `systems`, `engine`, `domain`, `kernel` | Direct `lehmerRng`/`seededLcg`/`createRng` factories (worldgen, combat/siege/beast/barbarian sub-streams seeded from keyed parents or worldgen seeds) | All | `tests/app/simulation-determinism.test.ts` | M1.2 (`#2456`) |
| `rng-preview` | `preview-rng-risk` | 3 | `systems` (1), `ui` (2) | Confirmed: `src/systems/city-bombardment-system.ts:187` (`previewUnitCityBombardment`) calls `createSimulationRng` with the execution key; `src/adapters/ui/civ-select.ts:281-282` uses `Date.now()` for random civ picker button | Human | Witness W2 below | M2.4 (`#2464`) |
| `save-codec` | `migration-or-normalizer` | 66 | `persistence` | Schema migrations (`save-migrations.ts`, `migrations/steps/*`) and unconditional normalizers (`save-state-normalization.ts`, `imported-save.ts`) | All | `tests/storage/save-migration-registries.test.ts` | M1.1 (`#2455`) / M1.2 (`#2456`) |
| `save-codec` | `serializer-or-parser` | 35 | `storage`, `controllers`, `persistence`, `ai`, `systems`, `ui` | `serializeSaveFile`/`parseSaveFile` (`JSON.stringify` without canonical key sort or outer versioned envelope) + diagnostic/comparison `JSON.stringify` | All | `tests/storage/save-file-transfer.test.ts` | M1.1 (`#2455`) / M1.2 (`#2456`) |
| `save-codec` | `storage-backend` | 34 | `storage`, `ui`, `controllers` | IndexedDB (`db.ts`, single autosave key per playthrough) + best-effort `localStorage` mirror (`save-manager.ts`) | Human | `tests/storage/save-manager.test.ts` | M1.3 (`#2457`) / M1.4 (`#2458`) |
| `spatial-loop` | `manual-spatial-loop` | 78 | `systems`, `ai`, `domain`, `engine`, `round-phases`, `persistence` | Direct iteration over `mapHexesInRange`/`mapNeighbors` for spawn, ambush, ZOC, threat, and encirclement scans | All | `tests/systems/unit-spawn-placement.test.ts` | M4.3 (`#2476`) / M4.4 (`#2477`) |
| `spawn-search` | `canonical-placement-helper` | 28 | `systems`, `persistence`, `ai`, `controllers` | Callers of `findLegalSpawnTile`, `findCityUnitSpawnTile`, `filterLegalSpawnTiles`, `isLegalSpawnTile`, `spawnNeighbours`, `buildSpawnPlacementIndex` | Human, AI Major, Minor, World | `tests/systems/unit-spawn-placement.test.ts` | M4.3 (`#2476`) / M4.4 (`#2477`) |
| `unit-creation` | `draft-counter-creation` | 31 | `systems`, `round-phases`, `ai`, `controllers`, `engine` | `createUnit`/`createUnitForCiv` invoked with owned `draftOf(state.idCounters)` or `WorkingState['idCounters']` | All | `#1976`, `tests/systems/unit-lifecycle.test.ts` | M4.4 (`#2477`) |
| `unit-creation` | `published-counter-creation` | 3 | `engine` (2), `systems` (1) | `src/engine/setup/game-state.ts:427-428` (`withStartingUnits` mutates setup-owned `world.idCounters` typed as `GameState`) and `src/systems/unit-trained-movement-bonus.ts:54` (`createUnitForCiv` accepts unannotated `IdCounters`) | Human, AI Major, Minor | Witness W8 below | M4.4 (`#2477`) |
| `unsorted-traversal` | `unsorted-collection-traversal` | 62 | `ai`, `systems`, `domain`, `engine`, `persistence` | `for..of` on transient `Map`/`Set` or `for..in` on non-model records in simulation modules; order depends on insertion sequence | All | `tests/app/simulation-determinism.test.ts` | M1.2 (`#2456`) |
| `unsorted-traversal` | `unsorted-state-traversal` | 654 | `systems`, `ai`, `domain`, `persistence`, `round-phases`, `engine` | `Object.keys`/`Object.values`/`Object.entries`/`for..in` over `GameState` dictionaries (`units`, `cities`, `civilizations`, `minorCivs`, `map.tiles`) without explicit `.sort()` | All | `tests/app/simulation-determinism.test.ts` | M1.2 (`#2456`) / M1.5 (`#2459`) |
<!-- M0_RECONCILIATION_END -->

**Reconciliation checksum:** 29 buckets across 16 categories = **5,919 rows** (exact match to `summary.totalRows = 5919` at `597229a54bcfc424c50502cafe08faaa135d794d`; 0 rows excluded).

### Area Totals Reconciliation

<!-- M0_AREA_START -->
| Area | Rows | Highlight / primary risk |
| --- | ---: | --- |
| `ai` | 2,181 | Raw `GameState` receivers, privileged reads, unsorted traversals, modifier copies |
| `systems` | 2,053 | Replacement creation, unsorted traversals, modifiers, 2 unannotated table writes, 1 preview RNG call |
| `ui` | 388 | 38 files importing `GameState`; raw-state receivers & unguarded privileged reads (0 published writes) |
| `domain` | 385 | Recently extracted `#2056` bounded contexts (`civs`, `networks`, `production`, `research`, `resources`, `roster`, `visibility`, `world`) |
| `persistence` | 286 | Save migrations, unconditional normalizers, unsorted dictionary walks |
| `engine` | 175 | Setup/worldgen `createNewGame`/`createHotSeatGame`, unkeyed worldgen PRNGs, starting-unit `idCounters` |
| `renderer` | 161 | 11 files importing `GameState`; raw-state receivers, privileged reads, 12 `performance.now()` clocks (0 published writes) |
| `controllers` | 118 | Dynamic callback/session ports, view-model draft `.sort()` copies, 0 published writes |
| `round-phases` | 102 | World phase orchestrators (`barbarians`, `beasts`, `minor-civs`, `pirates`, `rebels`, `economy`, `per-civ/*`) |
| `storage` | 44 | IndexedDB (`db.ts`), `localStorage` backup (`save-manager.ts`), uncanonicalized JSON transfer (`save-file-transfer.ts`) |
| `turn-engine` | 16 | `completed-round-orchestrator.ts`, `turn-manager.ts` (`phase.run` / `phases.*` dynamic edges) |
| `kernel` | 6 | Core RNG (`simulation-rng.ts`, `deterministic-rng.ts`) and `immutability.ts` |
| `adapters` | 3 | E2E harness port callbacks (`e2e-dev-harness.ts`, `e2e-runtime.ts`) |
| `core` | 1 | `notification-log.ts` |
| `root` | 0 | `src/main.ts` (143 LOC, 0 direct writes) |
<!-- M0_AREA_END -->

**Area checksum:** 15 areas = **5,919 rows** (exact match).

---

## 3. Actor-by-Action Coupling Matrix (11 Actions × 6 Actor Groups)

Every live action path traced directly from `597229a54bcfc424c50502cafe08faaa135d794d`. Unsupported cells state the exact reason and whether the asymmetry is **intended** (game rule) or **missing logic** (gap).

<!-- M0_MATRIX_START -->
| Action | Human (tap / hotkey / automation / standing) | AI Major (`basic-ai.ts` / `ai-major-turn.ts`) | Minor Civs (`minor-civ-system.ts` / `minor-civ-tactics.ts`) | Pirates (`pirate-system.ts` / `pirate-behavior.ts`) | Barbarians (`round-phases/barbarians.ts` / `barbarian-system.ts`) | Beasts / Crisis Forces / Rebels (`beasts.ts` / `rebels.ts`) |
| --- | --- | --- | --- | --- | --- | --- |
| **Movement** | Tap: `map-interaction-controller` → `resolveUnitMoveIntent` / `executeUnitMove` → `session.commit` → `bus` (`unit:moved`, contacts, village). Standing: `standing-orders.ts` (`applyAutoExploreOrder`, `advanceJourney`) → `executeUnitMove`. Hotkey: `Escape` cancels armed journey (`global-shortcuts.ts`). | `ai-major-turn.ts` / `ai-tactical-coordinator.ts` / `ai-idle-units.ts` / `ai-settler-escort.ts` → `executeUnitMove` → returned `GameState` → `bus`. | `processMinorCivTurn` → `walkNpcRoute` (`npc-world-actions.ts`) → `executeUnitMove` → returned state → `bus`. | `processPiratesForCompletedRound` → `pirate-behavior.ts` (`unit-low-level-move` ocean-only exemption) → returned state → `bus`. | `runBarbarians` → `processPurposefulBarbarians` → `walkNpcRoute` → `executeUnitMove` → returned state → `bus`. | Rebels: `processRebelTurn` → `walkNpcRoute` → `executeUnitMove`. Beasts: `runBeasts` → `processBeasts` (pre-filtered against `beastBlockedHexKeys` & ZOC) → direct `withUnit` position write (bypasses `executeUnitMove`). |
| **Melee attack** | `player-combat-actions.ts:executeAttack` → `canUnitAttackTarget` + `ensurePlayerWarState` → `resolveCombat` + `applyCombatOutcomeToState` → `session.batch`/`commit` → `combat:resolved`, quests, rewards, **controller-only** `applyDiplomaticReaction` on camp kill & immediate `conquestMinorCiv` on garrison kill. | `ai-unit-attack-execution.ts:executeAIUnitAttack` → `resolveUnitVsUnitAttack` (no auto war-declare) → `resolveCombat` + `applyCombatOutcomeToState` → quests **before** `combat:resolved` → `occupyMajorCity` (major cities only; no camp-kill minor reaction). | `processMinorCivTurn` → `resolveWorldActorAttack` (`npc-world-actions.ts`) → `resolveUnitVsUnitAttack` → `resolveCombat` + `applyCombatOutcomeToState` → `bus`. | `processPiratesForCompletedRound` → `resolveWorldActorAttack` / naval raid resolver → `resolveCombat` + `applyCombatOutcomeToState` → `bus`. | `runBarbarians` → `resolveWorldActorAttack` → `resolveUnitVsUnitAttack` → `resolveCombat` + `applyCombatOutcomeToState` → `bus`. | Rebels: `resolveWorldActorAttack`. Beasts: `runBeasts` → inline `resolveCombat` + `applyCombatOutcomeToState` + `buildCombatPresentation` → `bus` (separate from `resolveWorldActorAttack`). |
| **Ranged / city bombardment** | Tap: `player-combat-actions.ts:bombardCity` / `holdSiege` (`resolveCityInteraction` allows bombarding **garrisoned** cities) → `ensurePlayerWarState` → `resolveUnitCityBombardment` → `session.commit` → `city:bombarded`, `city:coastal-battery-fired`. Standing: `applyHoldSiegeOrder` re-validates via `resolveCityInteraction`. | `ai-tactics.ts:rankAttacks` (`getAttackTargets` **masks garrisoned cities as `unit` targets — #2366 gap!**) → `ai-major-turn.ts` / `ai-general-command.ts` → `resolveUnitCityBombardment` → returned state → `bus`. | `minor-civ-tactics.ts` → ranged unit attacks via `resolveWorldActorAttack`; city bombardment **Unsupported (intended: city-states defend territory, do not besiege foreign cities)**. | `pirate-system.ts` → naval raids & city counter-fire via `getCityCounterFireDamage` (`city-counter-fire` RNG key); coastal siege bombardment **Unsupported (intended: pirates plunder/blockade, never capture cities)**. | `runBarbarians` → `resolveCitySiegeDamage` + `applyCitySiegeOutcome` + `getCityCounterFireDamage` (garrison blocks damage; 0-HP sacks/destroys). No ranged stand-off bombardment (**intended**). | Beasts/Rebels: **Unsupported (intended: beasts engage units/lairs; rebels pillage and harass units via `rebel-behavior.ts`, never bombard cities)**. |
| **Found city** | `selection-commands-unit-actions.ts:onFoundCity` → `player-unit-actions.ts:foundCityAction` → `getCityFoundingBlockers` → `foundCityInState` → `session.commit` + `updateAndRefreshVisibility` → `city:founded`, `civilization:first-contact`. | `ai-founding-turn.ts:foundCities` & `ai-major-turn.ts` → `foundCityInState` → returned state → `bus` (`city:founded`). | **Unsupported (intended: city-states have one city; new city-states form only via barbarian camp evolution in `round-phases/minor-civs.ts`)**. | **Unsupported (intended: pirates operate from enclaves/fleets, never found cities)**. | **Unsupported (intended: barbarian camps spawn via `barbarian-camp-placement.ts` and evolve into minor civs)**. | **Unsupported (intended: non-city world actors)**. |
| **Production** | `city-panel-actions-controller.ts` → `enqueueCityProduction` / `removeCityProductionCommand` / `reorderCityProductionCommand` / `rushBuyActiveProduction` / `startLegendaryWonderBuild` → `session.commit` → round `per-civ/city-production.ts` completes item. | `ai-city-economy-turn.ts:runCityEconomies` & `ai-wonder-race.ts:startReadyWonders` → `enqueueCityProduction` / `rushBuyActiveProduction` / `startLegendaryWonderBuild` → returned state → round `per-civ/city-production.ts`. | `minor-civ-economy-system.ts` → internal garrison/building progression during `processMinorCivTurn` (uses `0.75` `productionMultiplier`, not major build queue; **intended asymmetry**). | `pirate-ecology.ts` / `pirate-system.ts` → fleet spawning by pressure/enclave rules (**intended asymmetry**). | `barbarian-system.ts` → camp pressure spawns raiders in `runBarbarians` (**intended asymmetry**). | Beasts: lair spawns in `runBeasts`; Crisis/Rebels: spawned by crisis/unrest triggers (**intended asymmetry**). |
| **Research** | `knowledge-panel-actions-controller.ts` → `enqueueResearch` / `moveQueuedResearch` / `removeQueuedResearch` (`planning-system.ts`) → `session.commit` → round `per-civ/research.ts` → `processResearch` / `settleCompletedTech` → `tech:completed`. | `basic-ai.ts:chooseResearch` → `ai-research.ts:applyAIResearch` → updates `techState` → `bus.emit('tech:started')` → round `per-civ/research.ts` → `processResearch`. | **Unsupported (intended: minor civs track world/regional era, not an independent tech tree)**. | **Unsupported (intended: pirate hulls scale with world era)**. | **Unsupported (intended: camp unit eligibility scales with regional era & observation)**. | **Unsupported (intended: beasts/crisis forces scale by era/lair growth)**. |
| **Crisis / concession** | Crisis aid: `city-panel-actions-controller.ts` → `applyQuarantine` / `applyRemedy` / `applyEmpireContainment` → `session.commit`. Unrest: `appeaseFaction` / `concedeFaction`. Event chains: `knowledge-panel-actions-controller.ts` → `chooseEventChainOption`. | Crisis aid: `pre-civ-reconciliation.ts` → `applyCrisisResponses` (`applyQuarantine`/`applyRemedy`/`applyEmpireContainment`) with reserve in `ai-gold-budget.ts`. Unrest: `basic-ai.ts:appeaseCities` (runs **after** routine spending!). **Missing logic (gap):** AI never calls `concedeFaction`; event chains auto-resolve outside `chooseEventChainOption`. | **Unsupported (intended: crises & faction unrest target major empires)**. | **Unsupported (intended: pirates are world-pressure actors, not crisis recipients)**. | **Unsupported (intended: barbarian hunts are crisis manifestations)**. | **Unsupported (intended: stampedes & rogue elephant hosts are crisis actors)**. |
| **Diplomacy** | `diplomacy-actions-controller.ts` & `espionage-panel-actions-controller.ts` → `declareMajorWar` / `makeMajorPeace` / treaties / tribute / vassalage / border confrontation / spy missions → `session.commit` → `bus` (`diplomacy:*`, `espionage:*`). | `basic-ai.ts:conductDiplomacy` (`ai-diplomacy-turn.ts`), `applyAiMinorCivQuestPayments`, `ai-espionage-turn.ts` (`stationDefensiveSpy`, `sweepCities`, `infiltrateCities`, `startSpyMissions`, `judgeCapturedSpies`), `applyAiGoPublic` → canonical diplomacy/espionage helpers → `bus`. | `minor-civ-system.ts` & `minor-civ-actions.ts` → influence decay, quests, coalition/league reactions, `setMinorCivWarState` (reactive/scheduled; **intended asymmetry**). | `pirate-system.ts` → letter-of-marque contracts & exposure raids (**intended asymmetry**). | **Unsupported (intended: always hostile to all civs)**. | **Unsupported (intended: always hostile world actors)**. |
| **Embark / disembark** | `selection-commands-transport.ts` & `player-combat-actions.ts` → `loadUnitOntoTransport` / `unloadUnitFromTransport` / `getEmbarkedAssaultTarget` + `detachCargoForEmbarkedAssault` → `session.commit` → `bus`. | `ai-major-turn.ts` & `ai-idle-cargo.ts:unloadIdleTransports` → `loadUnitOntoTransport` / `unloadUnitFromTransport` / `getEmbarkedAssaultTarget` + `detachCargoForEmbarkedAssault` → `executeAIUnitAttack` → `bus`. | **Unsupported (intended: minor civs operate land/coastal defenders around one city)**. | **Unsupported (intended: pirates are naval units only)**. | **Unsupported (intended: barbarians are land raiders)**. | **Unsupported (intended: beasts/rebels do not use naval transports)**. |
| **Upgrade unit** | `selection-commands-unit-actions.ts:onUpgradeUnit` → `evaluateUnitUpgrade` → `player-unit-actions.ts:executeUpgrade` → `applyUnitUpgradeToState` → `session.commit`. | `ai-major-turn.ts` → `ai-upgrades.ts:processAIUpgrades` → `evaluateUnitUpgrade` → `applyUnitUpgradeToState` → returned state (runs inside `plans` step, **before** `appease`!). | **Unsupported (intended: minor civs spawn era-appropriate garrisons rather than upgrading via gold)**. | **Unsupported (intended: pirate hulls spawn at world era)**. | **Unsupported (intended: barbarian rosters scale by camp eligibility)**. | **Unsupported (intended: beasts/crisis forces do not upgrade)**. |
| **Disband unit** | `selection-commands-unit-actions.ts:onDeleteUnit` → `unit-turn-flow.ts:showDeleteUnitConfirmation` (modal confirm) → `removeUnits(..., { reason: 'disbanded' })` → `session.commit` → `unit:destroyed`. | `basic-ai.ts:retireSurplusUnits` (`ai-force-lifecycle.ts`) → `removeUnits` (runs late in `AI_AGENDA`) and `ai-espionage-turn.ts` (`reason: 'consumed'`). | **Unsupported (intended: minor civs do not manually disband)**. | **Unsupported (intended: fleets despawn only when destroyed or hunt ends)**. | **Unsupported (intended: raiders never self-disband)**. | **Unsupported (intended: beasts/rebels only exit via combat or dispersal)**. |
<!-- M0_MATRIX_END -->

### Key Human vs AI Parity Diffs (Separating Intended Asymmetry from Defects)

| Dimension | Human path | AI Major path | Classification | Owning issue |
| --- | --- | --- | --- | --- |
| **City bombardment with garrison** | `resolveCityInteraction` offers Bombard / Hold Siege even when a garrison occupies the city | `rankAttacks` reads `getAttackTargets`, which returns `targetType: 'unit'` on any garrisoned city tile (`attack-targeting.ts:198-226`), so `bombard-city` is never generated | **Confirmed defect (#2366)** | M2.4 (`#2464`) / M4.6 (`#2479`) |
| **Camp destruction diplomatic reaction** | `player-combat-actions.ts:386-393` runs `applyDiplomaticReaction(..., 'camp_destroyed_nearby', ...)` for every minor civ after combat | `ai-unit-attack-execution.ts` does not call `applyDiplomaticReaction` after camp destruction | **Confirmed divergence** | M2.3 (`#2462`) |
| **Minor-civ conquest on garrison kill** | `player-combat-actions.ts:400-412` immediately calls `conquestMinorCiv` when combat clears a `mc-*` city's last defender (even without moving in or checking `canUnitOccupyCity`) | `ai-unit-attack-execution.ts:144-160` only auto-captures major civ cities (`working.civilizations[city.owner]`); minor-civ conquest requires a separate `executeMinorCityCapture` step | **Confirmed divergence** | M2.3 (`#2462`) |
| **Post-combat event order** | Emits `combat:resolved` **before** `emitMinorCivQuestTransitions` (`player-combat-actions.ts:360-367`) | Emits `emitMinorCivQuestTransitions` **before** `combat:resolved` (`ai-unit-attack-execution.ts:126-133`) | **Confirmed divergence** | M2.3 (`#2462`) |
| **War declaration on attack** | `ensurePlayerWarState` auto-declares war on neutral major/minor target before combat/bombardment | `executeAIUnitAttack` calls `resolveUnitVsUnitAttack` without declaring war; AI war declarations happen separately in `conductDiplomacy` | **Intended asymmetry** (UI confirm precedes `ensurePlayerWarState`), but must be explicit in unified command validator | M2.3 (`#2462`) / M2.6 (`#2466`) |
| **Crisis aid & unrest relief timing** | Player triggers `applyQuarantine`/`applyRemedy`/`applyEmpireContainment`, `appeaseFaction`, or `concedeFaction` at any point in turn | `applyCrisisResponses` runs in `pre-civ-reconciliation` (`ai-gold-budget.ts` reserves remedy gold); `appeaseCities` runs **after** `plans`/`marketplace`/`quest-payments`; `concedeFaction` is never called by AI | **Confirmed scheduling & choice gap** | M2.6 (`#2466`) / M4.5 (`#2478`) |
| **Beasts movement executor** | Human units always move via `executeUnitMove` (ZOC, contacts, villages, events) | `runBeasts` writes beast positions directly via `withUnit` (`round-phases/beasts.ts:125-131`) relying on pre-filtered `processBeasts` output | **Boundary bypass** | M2.2 (`#2461`) |
| **Settler escort & espionage scheduling** | Player manually moves escorts and dispatches spies in any order | `AI_AGENDA` runs `escorts` before `army`/`plans`, and espionage steps (`defensive-spy` → `sweeps` → `infiltration` → `go-public` → `spy-missions` → `captured-spies`) after `diplomacy` | **Intended scheduling**, audited for command routing | M2.7 (`#2467`) |
| **Refusal side effects** | Controller shows warning toast and leaves state untouched (`executeAttack`, `runBombardCity`, `performPreach`); repelled city assaults commit counter-fire damage | `occupyMajorCity` preserves repelled counter-fire `assault.state` (#522/#1901); failed unit attacks return original `state` | **Parity verified** (keep under shared command reducer) | M2.1–M2.4 (`#2460`–`#2464`) |

---

## 4. Verified Witnesses & Subsystem Audits

Every defect or risk listed below was traced directly to source code at `597229a54bcfc424c50502cafe08faaa135d794d`; automated witnesses W1, W2, and W6 are asserted in [immutable-state-ratchet.test.ts](../../tests/scripts/immutable-state-ratchet.test.ts).

1. **Witness W1 — Garrisoned city masks bombardment target (#2366 → M2.4 `#2464`, M4.6 `#2479`):**
   - `canUnitAttackTargetWith` (`src/systems/attack-targeting.ts:198-226`) checks `unitAt(state, lookup, targetKey)` first and returns `{ ok: true, targetType: 'unit', targetUnitId }` whenever any hostile unit occupies the tile, before ever checking `lookup.cityAt(targetKey)`.
   - `rankAttacks` (`src/engine/ai/ai-tactics.ts:413-431`) only builds `{ kind: 'bombard-city' }` when `target.result.targetType === 'city'`. Consequently, a siege or naval unit in range of a garrisoned hostile city never receives a `bombard-city` candidate in AI tactics.
2. **Witness W2 — Preview RNG coupling (`previewUnitCityBombardment` → M2.4 `#2464`):**
   - `src/systems/city-bombardment-system.ts:187` invokes `createSimulationRng(state, { domain: 'city-counter-fire', actorId: attacker.id, targetId: city.id })()` inside `previewUnitCityBombardment`.
   - **Confirmed behavior:** Because `createSimulationRng` is a pure keyed hash, calling it in the preview does **not** mutate `GameState` or advance any shared RNG cursor; however, it evaluates the exact execution roll ahead of time instead of computing a read-only range/expectation.
   - **Verified clean:** `buildBattleForecastView` (`src/application/view-models/battle-forecast-projection.ts`), `map-previews.ts`, and `advisor-system.ts` perform **zero** RNG calls.
3. **Witness W3 — Human vs AI combat consequence drift (M2.3 `#2462`):**
   - `player-combat-actions.ts:360-425` vs `ai-unit-attack-execution.ts:126-170`: opposite `combat:resolved` / `emitMinorCivQuestTransitions` ordering, human-only `applyDiplomaticReaction` after camp destruction, and human-only immediate `conquestMinorCiv` after garrison kill.
4. **Witness W4 — AI unrest/crisis priority & missing concession path (M2.6 `#2466`, M4.5 `#2478`):**
   - `AI_AGENDA` (`src/engine/ai/basic-ai.ts:163-179`) schedules `appeaseCities` after `plans` (upgrades), `marketplace`, `quest-payments`, and `open-trade-routes`; `applyCrisisResponses` runs in `pre-civ-reconciliation.ts:24-27`; AI has no caller for `concedeFaction`.
5. **Witness W5 — Raw `GameState` exposure across UI, renderer, and AI (M3.1–M3.6 `#2468`–`#2473`):**
   - M0.1 found **994** `raw-state-receiver` functions (`491` direct params, `390` closure captures, `113` props/ports) and **1,239** `privileged-read` sites (`267` locally guarded by `src/domain/visibility/**` helpers, `972` without a local guard) across 38 UI files, 11 renderer files, and `src/engine/ai/**`.
   - Existing `tests/engine/ai/ai-perception.test.ts` and `tests/application/controllers/*viewer-safety*.test.ts` guard specific hot-seat leaks, but raw `GameState` still crosses into UI panels and Canvas renderers rather than a projected `PlayerView`.
6. **Witness W6 — Save round-trip collection order & envelope (M1.1–M1.5 `#2455`–`#2459`):**
   - `GameState` contains **0** `Map`/`Set` fields (serializable plain objects only).
   - `serializeSaveFile` (`src/adapters/storage/save-file-transfer.ts:58-65`) emits raw `JSON.stringify(state)` with no versioned envelope and no canonical key ordering. While JSON round-trip preserves string-key insertion order (and re-sorts non-negative integer keys ascending per ECMA-262), **654** simulation sites traverse `GameState` records via unsorted `Object.keys`/`Object.values`/`Object.entries`/`for..in`, and `save-manager.ts` persists only one autosave generation per playthrough plus a best-effort `localStorage` backup.
7. **Witness W7 — Modifier application order (M4.1 `#2474`, M4.2 `#2475`):**
   - **Combat:** `calculateCombatStrengths` (base strength × health/terrain/fortification/flank/amphibious/supply/naval/promotion modifiers) → `resolveCombatStrengths` (`src/systems/combat-system.ts:421-467`, multiplying `×1.20` handler command and `×1.10` Accord Shield) → `resolveCombat` (`0.8–1.25` ratio swing × `20–30` base roll). Shared between resolver and forecast, but AI tactical estimators still carry separate heuristic factors (`modifier-factor`: 479 rows across `systems`/`ai`/`domain`).
   - **City yields:** `calculateCityLandYields` → `addCityStructureYields` (`src/systems/resource-system.ts:192-202`), while occupation (`0.5 | 0.75 | 1` in `city-occupation-system.ts`), unrest (`faction-unrest-model.ts`), and crisis (`crisis-effects.ts`) multipliers are applied separately downstream rather than produced from one explainable breakdown object.
8. **Witness W8 — Spawn overflow, spatial loops & counter ownership (M4.3 `#2476`, M4.4 `#2477`):**
   - `findCityUnitSpawnTile` (`src/systems/unit-spawn-placement.ts:100-128`) searches only radius 0..1 (`[city.position, ...spawnNeighbours]`) and returns `null` when full; `findStrandedUnitExit` (`unit-spawn-placement.ts:192-209`) searches radius 1..3 sorted by `(distance, hexKey)` then home city, silently leaving a stranded unit in place on `null`.
   - 78 manual `mapHexesInRange`/`mapNeighbors` spatial loops exist alongside 28 canonical placement-helper callers.
   - `src/systems/legendary-wonder-system.ts:536,552` writes to `projects: LegendaryWonderProjectTable` without a `Draft`/`WorkingState` type annotation; `src/engine/setup/game-state.ts:427-428` and `src/systems/unit-trained-movement-bonus.ts:54` pass unannotated `idCounters` into `createUnit`.
9. **Witness W9 — Asset paths & main-thread budgets (M5.1–M5.5 `#2481`–`#2485`):**
   - Verified **0** machine-local asset paths across `src/`, `public/`, and `scripts/`.
   - 12 `performance.now()` clocks live exclusively in `src/adapters/renderer/`; simulation and AI turns currently execute synchronously on the UI thread without cooperative yielding or a worker boundary.

---

## 5. Unresolved Decisions & Milestone 0 Exit

### Unresolved Decisions Deferred to Owning Milestones

1. **M1.1–M1.2 (`#2455`, `#2456`):** Whether canonical collection sorting runs on save write, load normalization, or both so historical golden migration digests (`tests/storage/fixtures/save-compat/golden-migration-digests.json`) remain comparable while new saves serialize canonically.
2. **M2.3 (`#2462`):** Whether minor-civ camp-destruction diplomatic reactions and immediate minor-civ city conquest on garrison kill should become shared post-combat consequences for both humans and AI majors, or whether minor-civ capture should require an explicit occupy step for both.
3. **M2.4 (`#2464`):** Whether `previewUnitCityBombardment` should display an expected damage range (min/expected/max) rather than calling `createSimulationRng` for a single roll.
4. **M4.3 (`#2476`):** Explicit overflow policy when radius 0..3 around a city is completely blocked (delay/queue production vs treasury refund vs explicit refusal).
5. **M4.5 (`#2478`):** Exact unrest threshold at which AI should prefer `concedeFaction` vs `appeaseFaction` before routine gold spending.

### Milestone 0 Exit Checklist

- [x] M0.1 (`#2453`) integrated on `main` (`597229a54bcfc424c50502cafe08faaa135d794d`; PRs `#2504`, `#2534`, `#2587`).
- [x] Reproducible M0.1 inventory reconciled 100% (`5,919 / 5,919` rows, 0 silent exclusions, zero-count categories explicit).
- [x] Complete 11 × 6 actor-by-action coupling matrix (`caller → validator → commit → observers`) with intended asymmetries separated from confirmed defects.
- [x] Reproducible automated witnesses (`W1`, `W2`, `W6`) and report reconciliation assertions in `tests/scripts/immutable-state-ratchet.test.ts`.
- [x] Historical baseline preserved under `#2004` generated-doc policy (`isGeneratedDocument === false`), zero gameplay edits, ready to unblock **M1.1 (`#2455`)**.
