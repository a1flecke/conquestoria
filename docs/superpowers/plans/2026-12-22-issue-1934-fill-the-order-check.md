# Fill-the-Order Check Implementation Plan

> **For agentic workers:** use superpowers:executing-plans, task by task, in this session. `CLAUDE.md` bans subagents in
> this repo, so superpowers:subagent-driven-development does not apply. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Fail a PR when a computer player keeps ordering units it has already been given.

**Architecture:** One small board per standing order source. A helper plans the turn, gives the civ what the order asks
for, plans again, and requires that source to stop asking. The same helper sweeps the saved CI campaign positions. A
completeness test makes a new source without a board fail.

**Tech Stack:** TypeScript, Vitest. Test files only; no file under `src/` changes.

**Spec:** `docs/superpowers/specs/2026-12-22-issue-1934-ai-mistake-shift-left-design.md`, part 1.

## Global Constraints

- No net increase in total test time. The PR body states seconds added and removed. If the total rises, do not merge.
- The check must fail with the #2221 fix removed, and with the #1693 city-overflow fix removed.
- A source may be deferred only with an issue number.
- Orders from war and defence plans are reported, never failed, in this PR.
- Work in the `ai-shift-left-1934` worktree. Run commands through `./scripts/dev.sh` or `./scripts/run-with-mise.sh`.
- Do not edit `src/ai/**`: another session is changing unit orders there. A real bug found here becomes an issue.
- `scripts/ci-test-shards.json` and `scripts/data/test-budget-ledger.json` are regenerated, never hand-edited.

## Review Focus

1. **An order merged with another for the same role.** The planner reports one total per role, so a satisfied source can
   look unmet because its neighbour is short. The board must isolate its source, or give enough units for both. (Task 2)
2. **A board that stops triggering its order.** The check would then pass while testing nothing. It must fail. (Task 1)
3. **An order filled with the wrong thing.** A galley does not satisfy sea scouting, and a map unit does not satisfy a
   spy order. This caused 30 false flags in the experiment. (Task 3)
4. **A source added later with no board.** It must fail and name the source. (Task 2)
5. **A civ with no city in a saved position.** The sweep must skip it, not crash. (Task 3)

## Files

| File | Responsibility |
|---|---|
| `tests/helpers/ai-order-fulfilment.ts` (new) | Ask, fill, ask again. Knows nothing about particular boards. |
| `tests/helpers/ai-order-boards.ts` (new) | One board per source, plus the builders moved out of the planning tests. |
| `tests/ai/ai-order-fulfilment.test.ts` (new) | Runs every board; completeness; helper controls. |
| `tests/helpers/corpus-ai-orders.ts` (new) | The sweep over saved CI positions. |
| `tests/ai/ai-prepared-turn.test.ts` | Imports the moved builders; one slow search fixed. |
| `tests/integration/state-machine-fuzzer-deep.test.ts` | One call to the sweep. |

---

### Task 1: The helper

**Files:** Create `tests/helpers/ai-order-fulfilment.ts`. Test: `tests/ai/ai-order-fulfilment.test.ts`.

**Interfaces, produced:**

```ts
type Planner = (state: GameState, civId: string) => { forceDemands: AIForceDemand[] };
/** Demands of `civId` still short (`missing > 0`) that name `source`; a trailing ':' matches as a prefix. */
export function unmetOrders(state: GameState, civId: string, source: string, plan?: Planner): AIForceDemand[];
export interface FillResult { asked: boolean; stoppedAfter: number | null; stillAsking: AIForceDemand[] }
/** Works on a structuredClone of `state`. `plan` defaults to `prepareMajorCivStrategicPlan`. */
export function fillUntilSatisfied(state: GameState, civId: string, source: string,
  fill: (state: GameState, order: AIForceDemand) => void, maxFills: number, plan?: Planner): FillResult;
/** Create the unit and add it to both the world and the civ's roster. */
export function giveUnit(state: GameState, civId: string, type: UnitType, at: HexCoord): Unit;
```

- [ ] **Step 1: Write the failing tests**, using stub planners so no game rule is involved:

```ts
const order = (missing: number) => ({ role: 'worker' as const, desired: 1, assigned: 0, missing, priority: 40, sourcePlanIds: ['stub'] });
const units = (s: GameState) => s.civilizations['ai-1']!.units.length;

it('reports how many units satisfied the order', () => {
  const state = createNewGame(undefined, 'order-helper', 'small');
  const start = units(state);
  const plan = (s: GameState) => ({ forceDemands: [order(Math.max(0, start + 2 - units(s)))] });
  expect(fillUntilSatisfied(state, 'ai-1', 'stub', giveWorker, 3, plan)).toEqual({ asked: true, stoppedAfter: 2, stillAsking: [] });
  expect(units(state)).toBe(start); // the caller's state is untouched
});
it('flags an order that ignores what the civ owns', () => {
  const result = fillUntilSatisfied(createNewGame(undefined, 'order-helper', 'small'), 'ai-1', 'stub', giveWorker, 3,
    () => ({ forceDemands: [order(1)] }));
  expect(result.stoppedAfter).toBeNull();
  expect(result.stillAsking).toHaveLength(1);
});
it('says so when the order was never asked for', () => {
  expect(fillUntilSatisfied(createNewGame(undefined, 'order-helper', 'small'), 'ai-1', 'stub', giveWorker, 3,
    () => ({ forceDemands: [] }))).toEqual({ asked: false, stoppedAfter: null, stillAsking: [] });
});
```

`giveWorker` gives one `worker` at the position of the civ's first unit.

- [ ] **Step 2:** Run `./scripts/dev.sh test tests/ai/ai-order-fulfilment.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement the three functions. Call `fill` with the current unmet order, then re-plan, up to `maxFills`.
- [ ] **Step 4:** Run it again. Expected: 3 passed.
- [ ] **Step 5:** Commit: `test(ai): helper that fills a unit order and plans again (#1934)`

---

### Task 2: A board for every standing order

**Files:** Create `tests/helpers/ai-order-boards.ts`. Modify `tests/ai/ai-prepared-turn.test.ts` and
`tests/ai/ai-order-fulfilment.test.ts`.

**Interfaces, consumed:** Task 1. **Produced:**

```ts
export interface OrderBoard {
  source: string; maxFills: number;
  build(): GameState;                                  // the ordering civ is always 'ai-1'
  fill(state: GameState, order: AIForceDemand): void;  // gives exactly one unit
}
export const ORDER_BOARDS: readonly OrderBoard[];
export const DEFERRED_ORDER_SOURCES: Readonly<Record<string, `#${number}`>>; // starts empty
export function missingOrderBoards(sources: Iterable<string>, boards?: readonly OrderBoard[]): string[];
```

Move these builders verbatim from `ai-prepared-turn.test.ts` into the new file, export them, and import them back:
`addSpacedCities`, `spyProcurementGame`, `stageHunt`, `undefendedPiratePort`, `tradeNeedFixture`, `islandPort`,
`civWithFrontier`. For the others, reuse the setup of the named existing test.

| Source | Board | Fill | `maxFills` |
|---|---|---|---:|
| `objective-readiness` | "preserves objective-readiness demand…" (unclaimed iron) | unit of the order's role | 1 |
| `home-guard` | "asks for a home guard at peace…" | `warrior` in the city | 2 |
| `crisis-response-readiness` | "trains nothing for a hunt camp…", with every unit of strength > 0 removed | `warrior` | 1 |
| `worker-infrastructure` | "demands one worker when a civilization owns none" | `worker` | 1 |
| `trade-procurement` | `tradeNeedFixture` | `merchant_wagon` | 1 |
| `espionage-procurement` | `spyProcurementGame` | `createSpyFromUnit`, then status `stationed` | 2 |
| `naval-reconnaissance` | `islandPort` | `trireme` on the sea tile | 1 |
| `land-reconnaissance` | `civWithFrontier` | `scout` | 1 |
| `naval-crisis-readiness` | `undefendedPiratePort` | first type in `eligibleUnitTypesByCity`, on adjacent coast | 1 |
| `observed-armor` | "caps visible armor response…", standard | unit with role `anti-armor` | 2 |
| `remembered-armor` | same, then `refreshMajorCivIntel`, then the tank tiles set to `fog` | same | 1 |
| `observed-air` | "creates Mobile AA demand…" | unit with role `air-defense` | 1 |
| `remembered-air` | same, then remembered as above | same | 1 |
| `defense-overflow:` | "stops asking for overflow defenders…", no spare warriors | `warrior`, cities in turn | 15 |
| `domination-threat:` | "feeds one frontline demand from an earned Domination threat" | `warrior` | 2 |

Two entries allow 2 or more because the home guard shares their role and asks after them.

- [ ] **Step 1: Write the failing tests**

```ts
const SOURCES = [...PLAN_AGNOSTIC_DEMAND_SOURCE_IDS, DEFENSE_OVERFLOW_SOURCE_PREFIX, DOMINATION_THREAT_SOURCE_PREFIX];

it('has a board or an issue for every standing order source', () => {
  expect(missingOrderBoards(SOURCES)).toEqual([]);
  expect(missingOrderBoards([...SOURCES, 'new-source'])).toEqual(['new-source']);
  expect(ORDER_BOARDS.map(board => board.source).filter(source => !SOURCES.includes(source))).toEqual([]);
});

it.each(ORDER_BOARDS)('$source stops once it is filled', board => {
  const result = fillUntilSatisfied(board.build(), 'ai-1', board.source, board.fill, board.maxFills);
  expect(result.asked, 'the board no longer triggers its order').toBe(true);
  expect(result.stillAsking, `still ordering after ${board.maxFills} units`).toEqual([]);
});
```

- [ ] **Step 2:** Run the file. Expected: FAIL, 15 sources missing.
- [ ] **Step 3:** Move the builders. Run `./scripts/dev.sh test tests/ai/ai-prepared-turn.test.ts`. Expected: 163 passed.
- [ ] **Step 4:** Add the 15 boards. In the crisis board, sort candidate camp tiles by distance first, then take the
  first one with no land path.
- [ ] **Step 5:** Run both files. Expected: all pass. If a board shows a real bug, open an issue, add the source to
  `DEFERRED_ORDER_SOURCES` with its number, and tell the user. Do not raise `maxFills` to make it pass.
- [ ] **Step 6: Prove it catches the two old bugs.** Edit locally, run, record the output for the PR, and undo:
  - #2221: in `src/ai/ai-prepared-turn.ts`, pass `freeUnits: []` to `droppedRepelDemandSeeds`. Expected: only
    `crisis-response-readiness` fails. A prototype has already shown this.
  - #1693: in `defenseOverflowDemandSeeds`, set `covered` to 0. Expected: `defense-overflow:` fails.
  - Run `git diff --stat -- src`. Expected: empty.
- [ ] **Step 7:** Commit: `test(ai): every standing unit order stops once it is filled (#1934)`

---

### Task 3: Sweep the saved CI positions

**Files:** Create `tests/helpers/corpus-ai-orders.ts`. Modify `tests/integration/state-machine-fuzzer-deep.test.ts`,
beside the existing `foreseeableAIRefusals` call. Test: `tests/ai/ai-order-fulfilment.test.ts`.

**Interfaces, consumed:** Task 1. **Produced:**

```ts
/** `failures`: orders whose sources are all standing and that never stop. `reported`: the same for any order a plan shares. */
export function unfillableOrders(state: GameState, context: string): { failures: string[]; reported: string[] };
export function fillStandingOrder(state: GameState, civId: string, order: AIForceDemand): void;
```

`fillStandingOrder` chooses by source: a stationed spy for `espionage-procurement`; the first
`isNavalReconnaissanceHull` type for `naval-reconnaissance`; the city and type named by `eligibleUnitTypesByCity` when
present; otherwise the first `UNIT_DEFINITIONS` type with the order's role, in the civ's first city. Sweep every
non-human civ that has a city, with `maxFills` 8. Each line reads `<context>: <civ> <role> <sources>`.

- [ ] **Step 1: Write the failing tests**

```ts
it('fills each standing order with something that satisfies it', () => {
  for (const source of ['espionage-procurement', 'naval-reconnaissance', 'naval-crisis-readiness']) {
    const board = ORDER_BOARDS.find(entry => entry.source === source)!;
    const fill = (s: GameState, order: AIForceDemand) => fillStandingOrder(s, 'ai-1', order);
    expect(fillUntilSatisfied(board.build(), 'ai-1', source, fill, 8).stillAsking, source).toEqual([]);
  }
});
it('skips a civ with no city', () => {
  expect(unfillableOrders(createNewGame(undefined, 'order-sweep', 'small'), 'start')).toEqual({ failures: [], reported: [] });
});
```

- [ ] **Step 2:** Run. Expected: FAIL, module not found. Implement, and run again. Expected: pass.
- [ ] **Step 3:** In the campaign loop, add `expect(orders.failures).toEqual([])`, and write `orders.reported` for each
  campaign to `.verification/ai-orders/<seed>.json`.
- [ ] **Step 4:** Run `./scripts/dev.sh test tests/integration/state-machine-fuzzer-deep.test.ts`. Expected: pass. Look
  into any failure as in Task 2, Step 5.
- [ ] **Step 5:** Commit: `test(ai): sweep saved campaign positions for orders that never stop (#1934)`

---

### Task 4: Pay for it, then publish

**Files:** Modify `tests/ai/ai-prepared-turn.test.ts`. Regenerate `scripts/ci-test-shards.json` and
`scripts/data/test-budget-ledger.json`. Modify `docs/docs-lifecycle-manifest.json`.

- [ ] **Step 1: Make the saving.** "scores from the nearest friendly city regardless of roster order" takes 5.8 s here
  and 3.5 s in the CI profile. It finds a path from every tile, sorts, and uses only the first. For `nearTile` and
  `farTile`, filter by distance, sort, then `.find` the first tile with a path. The tiles chosen and the assertion stay
  the same. Before editing, record the two chosen tiles, and check that they match afterwards.
- [ ] **Step 2: Measure.** Time the three changed test files on this branch and on `origin/main`, one run after the
  other, three times each. Compare medians. Expected: total not higher. If it is higher, stop and ask the user.
- [ ] **Step 3:** Run `./scripts/sync-main.sh`, then `yarn test:profile:default` and `yarn test:ci-shards:allocate`
  through `run-with-mise.sh`. Run `tests/scripts/ci-test-shard-selection.test.ts` and
  `tests/scripts/test-budget-ledger.test.ts`. Expected: pass.
- [ ] **Step 4:** Delete this plan file and its manifest entry: a delivered plan leaves the tree in the PR that completes
  it. Keep the design, because parts 2 to 4 are still open.
- [ ] **Step 5:** Run `./scripts/dev.sh verify-impact` and everything it requires. Commit.
- [ ] **Step 6:** Run `./scripts/push-branch.sh` and open a **draft** PR with `./scripts/pr-body.sh`. The body says it is
  part 1 of 4 for #1934 (without closing it), and gives the two proof runs, seconds added and removed, and what the check
  does not catch. Do not merge.
