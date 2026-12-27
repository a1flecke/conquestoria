---
paths:
  - "src/engine/turn/turn-manager.ts"
  - "src/engine/turn/round-phases/**"
  - "src/engine/turn/completed-round-orchestrator.ts"
  - "src/systems/unit-pathfinding.ts"
  - "src/kernel/binary-heap.ts"
  - "src/systems/unit-movement-cost.ts"
  - "src/systems/unit-movement-legality.ts"
  - "src/systems/unit-movement-queries.ts"
  - "src/systems/unit-movement-system.ts"
  - "src/systems/unit-movement-validation.ts"
  - "src/systems/fog-of-war.ts"
  - "src/systems/civilization-elimination-system.ts"
  - "src/adapters/storage/**"
  - "src/engine/persistence/**"
  - "src/engine/ai/ai-round-scheduler.ts"
  - "src/engine/ai/ai-major-turn.ts"
  - "src/engine/ai/ai-tactical-coordinator.ts"
  - "src/engine/ai/ai-kill-chain.ts"
  - "tests/perf/**"
  - "scripts/run-tests-by-local-tier.sh"
---

# Performance Budgets (#1007)

Two layers. Never conflate them.

## 1. Algorithmic regression budgets — a real merge gate

`tests/perf/algorithmic-budgets.test.ts` (in `SLOW_TEST_FILES`, so it runs in
`yarn test` / exactly one balanced CI shard / `yarn test:durable`). Every assertion is a
**machine-independent integer count** on a deterministic fixture
(`tests/perf/fixtures/crowded-state.ts`) — a `vi.spyOn` work counter
(`tests/perf/perf-probe.ts`), never a wall-clock. Counts come from spies on
`findPath`, `structuredClone`, `calculateCityYields` and the like
— zero production instrumentation (`tests/scripts/perf-isolation.test.ts` asserts
`src/**` never imports vitest, uses `vi.*`, or references `tests/perf`).

Checked-in numbers live in `tests/perf/baselines/algorithmic-baseline.json`
(**integers / ratios / budgets only** — a contamination test rejects any
wall-clock, date, path, or `node`/`cpu` key). Budgets are `measured × 1.5`.
Shape ratios are either an exact invariant (`1.0` — "must not scale with
entities at all", which `main` satisfies) or `main`'s current ratio `× 1.3`
(guard against *worsening*).

### Re-baselining

```
UPDATE_PERF_BASELINE=1 ./scripts/run-with-mise.sh yarn vitest run tests/perf/algorithmic-budgets.test.ts
```

- A PR that **deliberately** changes an algorithm's work regenerates the baseline in the same PR, with a one-line
  justification per changed number in the PR body, and re-runs `yarn perf:report`. Never widen a budget by hand.
- **Shape ratios are not re-baselined for a size change:** linear→quadratic is a bug or a reviewed decision.
- **A lower number is not automatically good** (the AI may have skipped work): check `yarn test:ai-long` and
  `ai-playability.test.ts` first. The `aiRound` budgets legitimately move with Domination-AI work (#985).

### Known super-linearities on `main` (guarded against *worsening*, tracked for fixing)

`aiRound` path work and `turn` heap-pop count are already super-linear in entity count on `96fb08e9`. Those guards
catch only a *further* regression; the #1007 follow-ups tighten them once `getMovementRangeDetails` and world-phase
pathfinding cost less.

### AI-round search cost is per search, not a fixture ratio (#1837)

`aiRound` heap pops are guarded two ways: the absolute budget on the larger fixture (volume, which
the AI's choices legitimately move) and GUARD 3b's per-search cost on each fixture, read from the
`findPath` spy: heap pops per step of the routes found, and heap pops per search that found nothing.
Do not reintroduce an e2/e1 ratio of total heap pops: the larger fixture closes more land to passage,
so its searches include real long detours, and a ratio of totals measures that, not search cost.

### A round of war is its own area (#2308)

In `aiRound` two AI civilizations are at war; in `aiWarRound` all are. Its `jointAttackSearches` and `combatForecasts`
are what fighting costs. Path work did not move when every order weighed every fight again.

### Precompute sort keys outside `.sort()` comparators (#1830)

Never scan an array (`Math.min(...positions.map(...))`, `visibleThreatCount()`, etc.) inside an `Array.prototype.sort` comparator. Precompute the numeric/string key once per candidate (or use a single linear min-scan when only the single best element `[0]` is needed, as in `rankWithdrawals` in `src/engine/ai/ai-tactics.ts`) so ranking stays O(R × T) with zero per-comparison allocations.

### Storage key-existence rule (#1830)

Never call `dbGet<GameState>()` just to test whether a persisted save exists (`listLoadableAutosaveMetas`, `hasAutoSave`, `rewriteLoadedSaveEntryNow`). Check presence against `dbGetAllKeys()` so autosave listing and per-turn housekeeping never deserialize full multi-megabyte `GameState` payloads. Pinned by `tests/adapters/storage/save-manager.test.ts`.

### Whole-state copies and per-round reuse (#1830, #1934)

Each rule below is pinned by the named test; how each optimisation works is in
`docs/rules-rationale/performance-budgets.md`.

- **No `structuredClone(state)` on a hot path.** A round makes none: `runCompletedRound` hands its frozen input to the first
  step, and every step returns a new state around the records it did not change (`turn-round-replay.test.ts`,
  `round-phases-structure.test.ts`, `algorithmic-budgets.test.ts`).
- **A step never copies its input to be safe from its own writes:** it does not write it. The improvement turn, the AI
  round, the city-states' turn and the quest transitions each run on a frozen input with a `structuredClone` spy
  (`improvement-turn-system.test.ts`, `ai-round-scheduler.test.ts`, `minor-civ-turn-owns-input.test.ts`,
  `quest-chain-system.test.ts`).
- **An event never carries a `GameState`:** a listener reads `getState()` at delivery and never queues a hot-seat entry
  itself (`game-event-buffer.test.ts` fails to compile otherwise).
- **The idle-queue pass** reuses one research baseline and ranking per state; a change that makes scoring read anything
  but the state and the residual demands drops the ranking reuse (`ai-production.test.ts`).
- **A forecast recomputes only what it changes** (#2303): a building forecast reuses the city's land yields
  (`calculateCityLandYields` reads no building; counted as `cityLandYieldCalls`) and prices one city's upkeep, and a
  queue pass carries its reserve check across enqueues (`research-output-system-baseline.test.ts`,
  `ai-production.test.ts`).
- **Full-map walks inside a round** use `mapTileKeys(tiles)` (and `mapTileCoordKeys` for coordinate lookups); nothing
  adds or deletes a tile key inside the cache (`map-tile-keys.test.ts`).
- **Reachability groups** are shared by a round's tile records with the same passable tiles (`getRoundTerrainShapes`);
  compare everything `getTerrainComponents` reads (`unit-pathfinding-cost.test.ts`).
- **A city's projection** settles only that city: change `normalizeWorkClaimsForCity` with `normalizeCityWorkClaims`
  (`city-work-claims-normalization.test.ts`, `city-work-projection.test.ts`).
- **`OperationalRouting`** caches per state object, keyed by owner and spy-or-not; widen the key if the answer starts
  depending on the unit itself.
- **ZoC in a range** comes from `createZoneOfControlProbe`; change it with `getZoneOfControlAt`
  (`zone-of-control-system.test.ts`). **Attack scans** use one tile index (`attack-targeting.test.ts`).
- **Last-seen refresh** takes `visibleKeys` only straight from `updateVisibility` (`last-seen-presentation.test.ts`).
  **Perception** keeps position keys for remembered resources (`ai-perception.test.ts`).

## 2. Wall-clock report — LOCAL only, never a gate

`yarn perf:report` (`scripts/run-perf-report.sh` → `vitest.perf.config.ts` →
`tests/perf/report/**`). Excluded from `yarn test` / `test:regular` / `test:intensive-simulations` /
`verify:push` / the pre-push hooks / CI **unconditionally** by
`vite.config.ts`'s `test.exclude`. Writes `.verification/perf/report.json`
(deterministic counts, diffable) and `.verification/perf/report.timings.json`
(machine-specific `performance.now()` deltas + node/cpu — asserted on nowhere).

Run it before finishing a change to: turn orchestration, a full AI round,
pathfinding, the movement-cost model, visibility, save serialize / parse /
normalize, or any new per-turn system. Not for docs / assets / copy / CSS /
unrelated test refactors.
