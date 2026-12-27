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

The four counts cover the listed syntax and files only. The next M0.1 slice must trace callbacks and mutation helpers, map structural and collection aliases, and distinguish writes to published state from owned drafts and replacement state. The broader inventory still needs privileged reads and their guards, RNG and codec paths, modifiers, and spawn searches before handing off to M0.2.
