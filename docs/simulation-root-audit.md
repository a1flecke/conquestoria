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
| Human hoard choice | `maybeShowPendingHoardChoice` passes the current session state and captured lair and civ IDs to `applyHoardChoice`. The owning system filters pending choices, then constructs an indexed civ replacement for gold or idle lore, an indexed lair replacement for a trophy, or threads the lore award through `applyResearchGain` and `processResearch`. The latter builds a research queue and may replace espionage records or charge eligible units using a new units table. The callback commits the returned state, then emits `beast:hoard-claimed`. Tech completion events can reach the live bus during the reward call, before its commit. [Composition](../src/application/bootstrap.ts) · [Hoard system](../src/systems/beast-system.ts) · [Research completion](../src/systems/tech-completion-system.ts) |
| Human General choice | `maybeShowPendingGeneralChoice` passes session state to `spawnGeneralForCiv`. The owner looks up `state.civilizations[civId]` and the capital by computed keys. It filters the pending choice on forfeiture or allocates a unit via `createUnit`. The `idCounters` alias is a deep clone, and `createUnit` increments its `nextUnitId` through the argument. The returned state installs that copy, a new indexed unit, the updated civ record and history, and the filtered pending choices. The callback commits the returned state. [General system](../src/systems/great-general-system.ts) · [Unit construction](../src/systems/unit-lifecycle.ts) |
| Reward notifications | The registered hoard listener and the General callback's notifier both reach `deliver`. It reads current session state, creates a replacement log and counter with `withNotification`, and may add a hot-seat event through `withCollectedEvent`. The list trim mutates a fresh spread array. Composition wires `recordBookkeeping` to `unpublished.adopt(next, 'presentation-bookkeeping')`. For the reward state itself, `GameSession.commit` installs through `freezePublishedState` and requests publication to subscribers, including the renderer and HUD. [Hoard listener](../src/application/presentation/register-beast-presentation.ts) · [Delivery](../src/application/notification-delivery.ts) · [Session](../src/application/game-session.ts) |
| Completed-round dispatch | The HUD's `onEndTurn` calls `turnFlow.endTurn`. The solo controller invokes the replay port `runCurrentCompletedRound`; the completed hot-seat transaction receives the same function as its simulation callback. That port calls `runCampaignRound`, which wires `runCompletedRound`'s `world` callback to `processTurn`. The orchestrator freezes the initial state in development and tests and threads the prior result into each callback. The reducer invokes `phase.run(current, context)`. The registry binds the audited `beast-rewards` entry to `runBeastRewards`. It threads AI choices through the same `applyHoardChoice` helper and replaces stale pending choices. It also destructures `grossGoldByCiv` from the fresh round context and writes the accumulator by computed civ ID. The economy phase consumes that accumulator. [HUD dispatch](../src/application/controllers/game-session-controller.ts) · [Replay port](../src/application/controllers/turn-round-replay.ts) · [Round registry](../src/engine/turn/round-phases/index.ts) · [Beast rewards](../src/engine/turn/round-phases/beast-rewards.ts) |
| Completed-round publication | Solo adopts the successful state with `presentation-deferred`, releases buffered events, sets the renderer state and refreshes the HUD after replay. The victory and presentation-error branches use `session.commit`. In completed hot-seat handoff the transaction prepares and adopts the state with `viewer-not-yet-revealed` before event release and persistence. Viewer entry commits on reveal. A failed simulation returns its original state and discards buffered events. [Controller](../src/application/controllers/turn-flow-controller.ts) · [Handoff transaction](../src/engine/turn/completed-round-handoff.ts) · [Orchestrator](../src/engine/turn/completed-round-orchestrator.ts) |

Reproduce the totals from the inventory with:

```sh
./scripts/run-with-mise.sh yarn audit:simulation-roots
```

At the source revision `f52f87c07f1164507c169ac767b7a97df41fc533`, the extended inventory reports 34 downstream rows. There are 19 replacement constructions, five owned-draft writes (three direct, two mutator calls), ten unresolved dispatch rows, and zero writes to a published-state object. No scan row has a reproducer establishing a gameplay defect. The focused round-order characterization uses the same three state and event digest pairs listed above.

### Open edges and M0.1 handoff

- The audited registry edge reaches `runBeastRewards`. Other phase handlers and the improvement, AI-major, and postprocess callback subtrees need their own write traces. This slice follows the trophy accumulator to its economy consumer and leaves the rest of economy settlement open.
- The runtime subscriber sets for reward and research events, session publications, and completed-round event replay remain open. The registered hoard notification path is covered. The General's explicit acknowledgment uses the same delivery path.
- Continue the downstream-write inventory outside these paths and the inventories of privileged reads, RNG and save codecs, modifiers, and placement searches under [#2453](https://github.com/a1flecke/conquestoria/issues/2453). Reconcile the resulting rows and evidence on the integrated revision before starting [M0.2](https://github.com/a1flecke/conquestoria/issues/2454).

SpannerCG was checked before discovery. This agent session had no registered `spannercg_*` MCP tools, so there is no query result or indexed revision to report. The trace used scoped source searches, direct reads, and TypeScript reference resolution.
