# Simulation root audit

First slice of [M0.1](https://github.com/a1flecke/conquestoria/issues/2453) in the [determinism and seat isolation epic](https://github.com/a1flecke/conquestoria/issues/2452). The inventory identifies direct write expressions in the two entry files and the files that wire their immediate owners. It provides the starting point for tracing writes through downstream calls.

```sh
./scripts/run-with-mise.sh yarn audit:simulation-roots
```

The command emits versioned JSON with the measured Git revision, file counts and source-ordered rows. Each row includes category, relative path, one-based line and column, receiver model, expression, enclosing caller and disposition. The scanner counts physical lines, including blank and comment lines, and counts each assignment, compound assignment, increment, decrement or delete expression once if its target is a property or index access with a recognized state model in its receiver chain. It resolves `GameState`, `City`, `Civilization`, `GameMap`, `HexTile` and `Unit` via the TypeScript checker and the core type exports. The disposition requires a caller trace to determine ownership.

## Baseline

| File | Lines | Direct write candidates |
| --- | ---: | ---: |
| `src/main.ts` | 143 | 0 |
| `src/application/bootstrap.ts` | 879 | 0 |
| `src/engine/turn/turn-manager.ts` | 20 | 0 |
| `src/engine/turn/round-phases/index.ts` | 70 | 0 |

Measured at `975e7160562c25d5913ceaf4650bb7e2c8878fee`. The round-order characterization pins whole-state digests `dc420c1ad346`, `fb38138cb9fd` and `71d1c07731d0` across three turns, with respective event digests `53c13c7332e5`, `c67872c66093` and `fe2300b93c09`. The fixture also checks the phase trace. [Round order test](../tests/engine/turn/round-phase-order.test.ts) · [Pinned digests](../tests/core/fixtures/round-phase-golden.json)

## Downstream owners

| Entry | Reachable behavior to audit |
| --- | --- |
| `main` → `createAppComposition` | Wires `createPlayerActionController`, `createMapInteractionController`, `createTurnFlowController` and `createGameSessionController`. The session port exposes state reads and publication to the controllers. Composition-local hoard and general reward callbacks pass state to `applyHoardChoice` and `spawnGeneralForCiv`, then publish the returned state with `session.commit`. [Composition](../src/application/bootstrap.ts) · [Session port](../src/application/ports.ts) |
| End turn → `runCampaignRound` → `runCompletedRound` | The replay controller supplies improvements, AI majors, world and postprocess callbacks. `runCompletedRound` freezes published input in development and tests, buffers events and returns the resulting state with those events. [Turn flow](../src/application/controllers/turn-flow-controller.ts) · [Round replay](../src/application/controllers/turn-round-replay.ts) · [Orchestrator](../src/engine/turn/completed-round-orchestrator.ts) |
| World callback → `processTurn` | Reduces the ordered `ROUND_PHASES` registry via `phase.run(current, context)`. Concrete phase handlers own the downstream calls. The finalization handler produces the end-of-round state. [Reducer](../src/engine/turn/turn-manager.ts) · [Phase registry](../src/engine/turn/round-phases/index.ts) · [Finalization](../src/engine/turn/round-phases/finalization.ts) |

## Downstream write and ownership slice

The same command now emits version 2 JSON. The four root measurements above retain their original counting rule. Downstream rows use the relative path, line, column and category as the source identity within the stamped revision. Each row includes an ownership disposition and supporting reason. Nested record literals inside one replacement are grouped with the outer expression. A write that installs a freshly constructed record in an owned table has both a write row and a construction row.

The TypeScript checker resolves local identifiers and helper signatures, including imported helpers and re-exports. The covered scopes and ownership facts for flow-dependent locals are recorded in the script. Provenance follows constant aliases, destructuring, indexed receivers, the checked `requireIndex` accessor and arguments to selected helpers. A shallow spread owns its outer record and may share nested objects. The slice tracks state and session-relevant working data. Temporary lookup sets, presentation-only scratch lists, and local variable rebinding are excluded.

| Scope | Writes and publication |
| --- | --- |
| Human hoard choice | `maybeShowPendingHoardChoice` passes the current session state and captured lair and civ IDs to `applyHoardChoice`. The owning system filters pending choices, then constructs an indexed civ replacement for gold or idle lore, an indexed lair replacement for a trophy, or threads the lore award through `applyResearchGain` and `processResearch`. The latter builds a research queue and may replace espionage records or charge eligible units using a new units table. The callback commits the returned state, then emits `beast:hoard-claimed`. Tech completion events can reach the live bus during the reward call, before its commit. [Composition](../src/application/bootstrap.ts) · [Hoard system](../src/systems/beast-system.ts) · [Research completion](../src/domain/cities/tech-completion.commands.ts) |
| Human General choice | `maybeShowPendingGeneralChoice` passes session state to `spawnGeneralForCiv`. The owner looks up `state.civilizations[civId]` and the capital by computed keys. It filters the pending choice on forfeiture or allocates a unit via `createUnit`. The `idCounters` alias is a deep clone, and `createUnit` increments its `nextUnitId` through the argument. The returned state installs that copy, a new indexed unit, the updated civ record and history, and the filtered pending choices. The callback commits the returned state. [General system](../src/systems/great-general-system.ts) · [Unit construction](../src/domain/units/unit-creation.commands.ts) |
| Reward notifications | The registered hoard listener and the General callback's notifier both reach `deliver`. It reads current session state, creates a replacement log and counter with `withNotification`, and may add a hot-seat event through `withCollectedEvent`. The list trim mutates a fresh spread array. Composition wires `recordBookkeeping` to `unpublished.adopt(next, 'presentation-bookkeeping')`. For the reward state itself, `GameSession.commit` installs through `freezePublishedState` and requests publication to subscribers, including the renderer and HUD. [Hoard listener](../src/application/presentation/register-beast-presentation.ts) · [Delivery](../src/application/notification-delivery.ts) · [Session](../src/application/game-session.ts) |
| Completed-round dispatch | The HUD's `onEndTurn` calls `turnFlow.endTurn`. The solo controller invokes the replay port `runCurrentCompletedRound`; the completed hot-seat transaction receives the same function as its simulation callback. That port calls `runCampaignRound`, which wires `runCompletedRound`'s `world` callback to `processTurn`. The orchestrator freezes the initial state in development and tests and threads the prior result into each callback. The reducer invokes `phase.run(current, context)`. The registry binds the audited `beast-rewards` entry to `runBeastRewards`. It threads AI choices through the same `applyHoardChoice` helper and replaces stale pending choices. It also destructures `grossGoldByCiv` from the fresh round context and writes the accumulator by computed civ ID. The economy phase consumes that accumulator. [HUD dispatch](../src/application/controllers/game-session-controller.ts) · [Replay port](../src/application/controllers/turn-round-replay.ts) · [Round registry](../src/engine/turn/round-phases/index.ts) · [Beast rewards](../src/engine/turn/round-phases/beast-rewards.ts) |
| Completed-round publication | Solo adopts the successful state with `presentation-deferred`, releases buffered events, sets the renderer state and refreshes the HUD after replay. The victory and presentation-error branches use `session.commit`. In completed hot-seat handoff the transaction prepares and adopts the state with `viewer-not-yet-revealed` before event release and persistence. Viewer entry commits on reveal. A failed simulation returns its original state and discards buffered events. [Controller](../src/application/controllers/turn-flow-controller.ts) · [Handoff transaction](../src/engine/turn/completed-round-handoff.ts) · [Orchestrator](../src/engine/turn/completed-round-orchestrator.ts) |

Reproduce the totals from the inventory with:

```sh
./scripts/run-with-mise.sh yarn audit:simulation-roots
```

At the source revision `f52f87c07f1164507c169ac767b7a97df41fc533`, the extended inventory reports 34 downstream rows. There are 19 replacement constructions, five owned-draft writes (three direct, two mutator calls), ten unresolved dispatch rows, and zero writes to a published-state object. No scan row has a reproducer establishing a gameplay defect. The focused round-order characterization uses the same three state and event digest pairs listed above.

### Complete M0.1 baseline inventory (v3)

The command now emits version 3 JSON across the full `src/` TypeScript program (preserving the exact four-root LOC/direct-write measurement rule and `inventoryRootWrites` / `inventoryDownstreamWrites` exports):

```sh
./scripts/run-with-mise.sh yarn audit:simulation-roots
./scripts/run-with-mise.sh yarn audit:simulation-roots --summary
```

Each row carries `category`, `area`, `path`, `line`, `column`, `symbol`, `expression`, `caller`, `disposition`, and `reason`, deduplicated by `(category, path, line, column, symbol)` and canonically sorted so repeated clean runs produce byte-identical JSON. The modular TypeScript-checker scanners live in [simulation-root-audit.mjs](../scripts/simulation-root-audit.mjs) and `scripts/simulation-audit/` (`shared.mjs`, `write-inventory.mjs`, `privileged-reads.mjs`, `determinism-and-domain.mjs`), resolving models from `src/core/types*`, `src/core/working-state.ts`, `src/domain/world/world.types.ts`, and `src/kernel/immutability.ts` through aliases, re-exports, destructuring, computed keys, and callback arguments.

Measured at `88db00e7beeab11026e80dc961536ac61017b0b1` (two clean runs produced byte-identical JSON):

| Root file | Lines | Direct write candidates |
| --- | ---: | ---: |
| `src/main.ts` | 143 | 0 |
| `src/application/bootstrap.ts` | 879 | 0 |
| `src/engine/turn/turn-manager.ts` | 20 | 0 |
| `src/engine/turn/round-phases/index.ts` | 72 | 0 |

| Category | Rows | Key dispositions |
| --- | ---: | --- |
| `direct-write` | 312 | `owned-draft-write`, `published-state-write` (2), `unresolved` |
| `mutator-call` | 138 | `owned-draft-write`, `unresolved` |
| `replacement` | 1,329 | `replacement-state-creation` (1,329) |
| `dynamic-call` | 183 | `unresolved` (183) |
| `raw-state-receiver` | 995 | `direct-param` (491), `closure-capture` (391), `props-or-port` (113) |
| `privileged-read` | 1,240 | `unguarded-privileged-read` (973), `guarded-read` (267) |
| `rng-factory` | 114 | `keyed-simulation-rng`, `unkeyed-prng`, `ambient-random-or-clock` (25) |
| `rng-draw` | 126 | `keyed-simulation-rng`, `unkeyed-prng` |
| `rng-preview` | 3 | `preview-rng-risk` (3) |
| `unsorted-traversal` | 717 | `unsorted-state-traversal` (655), `unsorted-collection-traversal` (62) |
| `save-codec` | 135 | `migration-or-normalizer` (66), `serializer-or-parser` (35), `storage-backend` (34) |
| `modifier-factor` | 479 | `target-factor-literal` (295), `yield-or-combat-multiplier` (184) |
| `spatial-loop` | 78 | `manual-spatial-loop` (78) |
| `spawn-search` | 28 | `canonical-placement-helper` (28) |
| `unit-creation` | 34 | `draft-counter-creation` (31), `published-counter-creation` (3) |
| `ownership-transfer` | 11 | `ownership-transfer` (11) |
| **Total** | **5,922** | — |

| Highlighted area | Total rows | Notes |
| --- | ---: | --- |
| `root` (`src/main.ts`) | 0 | Zero writes or dynamic dispatches |
| `controllers` (`src/application/**`) | 118 | Zero published-state writes; includes view-model `.sort()` draft copies and dynamic port callbacks |
| `ui` (`src/adapters/ui/**`) | 388 | Raw `GameState` receivers, privileged reads, and UI timestamps; zero published-state writes |
| `renderer` (`src/adapters/renderer/**`) | 161 | Raw `GameState` receivers, privileged reads, and `performance.now()` animation clocks; zero published-state writes |
| `ai` (`src/engine/ai/**`) | 2,183 | Raw `GameState` receivers, privileged reads, unsorted traversals, and tactical modifier factors |
| `systems` (`src/systems/**`) | 2,214 | Replacement state creation, owned-draft writes, 2 unannotated `LegendaryWonderProjectTable` write candidates (`seedCityLegendaryWonderProjects`), 1 preview-context RNG call (`previewUnitCityBombardment`), spawn searches, spatial loops, and ownership transfers |

### M0.1 → M0.2 handoff

- All M0.1 ([#2453](https://github.com/a1flecke/conquestoria/issues/2453)) inventory categories are now emitted deterministically by `./scripts/run-with-mise.sh yarn audit:simulation-roots` with fixture coverage in [immutable-state-ratchet.test.ts](../tests/scripts/immutable-state-ratchet.test.ts) (indirect writes, `Object.assign`, collection mutators, guarded vs unguarded reads, RNG previews, unsorted vs sorted traversals, save codecs, gameplay vs UI style literals, spatial loops, creation counter ownership, and false-positive exclusions).
- **Notable M0.2 triage inputs surfaced by the scan (unconfirmed until M0.2 reproduces them):**
  - `src/domain/wonders/project-seeding.commands.ts:116, 132` (`seedCityLegendaryWonderProjects`): writes to `projects: LegendaryWonderProjectTable` (not typed as `Draft`/`WorkingState`).
  - `src/systems/city-bombardment-system.ts:187` (`previewUnitCityBombardment`): invokes `createSimulationRng(state, { domain: 'city-counter-fire', ... })()` in a preview function.
  - `src/engine/setup/game-state.ts:427-428` and `src/domain/units/unit-creation.commands.ts:48`: `createUnit` called with non-`Draft`-annotated `idCounters` parameter/field.
  - 973 unguarded privileged reads and 995 raw `GameState` receivers across UI, renderer, and AI; 717 unsorted state/collection traversals in simulation modules.
- **Next milestone step:** Proceed to [M0.2](https://github.com/a1flecke/conquestoria/issues/2454) to build the actor-by-action matrix (`caller → validator → commit → observers`), classify every inventory row with reproducible witnesses, and commit `docs/audits/baseline-coupling-report.md` to close Milestone 0. No gameplay changes were made in M0.1.

SpannerCG was checked before discovery. This agent session had no registered `spannercg_*` MCP tools, so there is no query result or indexed revision to report. The trace used scoped source searches, direct reads, and TypeScript compiler/type-checker resolution.
