# Scenario Engine Design & Contract (#2332 — S1)

Status: **Active** (tracks Epic `#2332`, Phases 1–2).

## 1. Purpose & Guiding Invariants

Conquestoria scenarios are short, replayable, authored setups (target 30–60 minutes) with explicit goals, turn limits, medals, and a **Keep playing** path that transitions seamlessly into a normal campaign.

1. **One engine, zero duplication.** Dev/test scenarios (`?scenario=`) and player-facing scenarios share the same canonical builder core (`src/engine/setup/scenario-builder.ts`) and generic canonical steps (`src/engine/setup/scenario-types.ts`). Every step invokes canonical gameplay constructors (`createUnit`, `foundCity`, bilateral diplomacy, etc.) rather than hand-crafting partial entities.
2. **Production isolation.** Dev/debug and freight-playtest steps (`freight-coast`, `freight-replay`) and the dev registry (`src/engine/setup/scenarios.ts`) live behind `src/engine/setup/dev-scenario-builder.ts` and `import.meta.env.DEV`, never imported by production code or the production builder.
3. **Scenarios are data.** Authoring a new scenario (S9–S11 and future scenarios) adds a typed data definition, not bespoke engine branches.
4. **Honest, visible goals.** The active goal, turns remaining, medal criteria, and live progress are always readable by the active seat without leaking fog-hidden information.
5. **Scenario outcome is separate from campaign victory.** Resolving a scenario does not set `state.gameOver = true`, so **Keep playing** continues the exact same world as a normal campaign.
6. **Hot-seat first-class & deterministic.** All queries use `state.currentPlayer` (never `'player'`), hide other seats' secrets, and produce identical results across save/reload for the same seed and actions.
7. **Zero regression to normal campaigns.** When `state.scenario` is absent (`undefined`), turn processing, victory evaluation, AI, and saves behave identically to today.

> **Codebase delta from the 2026-12-25 issue snapshot:** `src/testing/scenario-builder.ts` was already relocated to `src/engine/setup/scenario-builder.ts` (in the `engine` layer of `architecture/layers.mjs`) prior to S2. S2 completes production readiness by decoupling `scenario-builder.ts` and `scenario-types.ts` from `freight-*` steps and `scenarios.ts`, and locking that boundary in `architecture/module-rules.mjs`.

---

## 2. Definition Format (Data Contract)

### 2.1 Core Builder Definition (`ScenarioDefinition`)

Lives in `src/engine/setup/scenario-types.ts` (production-safe):

- `name: string` — stable kebab-case identifier (unique across the registry).
- `description: string` — concise summary.
- `seed: string` — deterministic seed passed to `createNewGame` / `createHotSeatGame`.
- `base: ScenarioBase` — `{ kind: 'solo', config: SoloSetupConfig } | { kind: 'hotSeat', config: HotSeatConfig }`.
- `steps: readonly ScenarioStep[]` — ordered canonical setup steps:
  - **Existing generic steps (S2):** `terrain`, `unit`, `city`, `camp`, `tech`, `diplomacy`, `gold`.
  - **Planned authored-position steps (S3):** `clear-starting-units`, `terrain-region`, `river`, `city-state` / `city-details` (buildings, walls, population, territory, unrest), `map-knowledge` (prior survey/visibility), and `world-rules` (enable/disable beasts, pirates, barbarians, city-states, crises per scenario).

Dev-only extensions (`freight-coast`, `freight-replay`) are defined as `DevScenarioStep = ScenarioStep | FreightCoastStep | FreightReplayStep` in `src/engine/setup/dev-scenario-builder.ts`, never in `scenario-types.ts`.

### 2.2 Player-Facing Scenario Definition (`PlayerScenarioDefinition`, S4–S7)

Extends `ScenarioDefinition` with player-facing metadata and rules (stored as plain data):

- `id: string` — stable persistent ID used as the records key (never renamed after shipping).
- `title: string`, `subtitle: string`, `briefing: string`, `expectedMinutes: readonly [number, number]`.
- `seats: readonly ScenarioSeatDefinition[]` — playable seats (`slotId`, `label`, `summary`, `playableInSolo`, `playableInHotSeat`, `defaultDifficulty`).
- `turnLimit: number` — positive integer; scenario resolves no later than `startTurn + turnLimit`.
- `goals: readonly ScenarioGoalDefinition[]` — per-seat or shared win/loss objectives (Section 4).
- `medals: readonly ScenarioMedalDefinition[]` — Bronze/Silver/Gold criteria per seat (Section 5).
- `scheduledEvents: readonly ScenarioScheduledEvent[]` — turn- or condition-triggered events (S5; reinforcements, announcements, diplomatic shifts), each with a stable `id` so it fires at most once across reloads.
- `worldRules?: ScenarioWorldRules` — opt-in/opt-out toggles for beasts, pirates, barbarians, city-states, and crises.

---

## 3. Saved State (`GameState.scenario`, S4–S5)

Persisted as a single optional plain-object field on `GameState`:

```ts
export type ScenarioPhase = 'active' | 'resolved' | 'continued';

export interface ScenarioRuntimeState {
  readonly scenarioId: string;
  readonly phase: ScenarioPhase;
  readonly startTurn: number;
  readonly turnLimit: number;
  readonly humanSeatIds: readonly string[];
  readonly firedEventIds: readonly string[];
  readonly counters: Readonly<Record<string, number>>; // e.g., losses/walls tracked deterministically
  readonly outcome?: ScenarioOutcome;
}

export interface ScenarioOutcome {
  readonly resolvedTurn: number;
  readonly winnerSeatIds: readonly string[];
  readonly reason: ScenarioGoalKind | 'turn-limit' | 'all-humans-eliminated';
  readonly medalsBySeat: Readonly<Record<string, 'none' | 'bronze' | 'silver' | 'gold'>>;
  readonly scoreBySeat: Readonly<Record<string, number>>;
}
```

### Save-Compatibility Contract
- Normal campaigns omit `state.scenario` (`undefined`); older saves load with `scenario: undefined` and zero behavioral change.
- `normalizeLoadedState` validates/normalizes `state.scenario` defensively if present, never recomputing an already-recorded `outcome`.
- `eliminated-civ-areas.ts` registers `scenario` explicitly so civ-elimination invariants remain exhaustive.
- `firedEventIds` and `counters` are persisted in `GameState` so saving and reloading mid-scenario produces the exact same event firing, goal resolution, and medals.

---

## 4. Goal Types, Evaluation Point & Tie-Break (S4)

### 4.1 Initial Goal Types
1. **`hold-city`** (`seatId`, `cityId` or `cityKey`, `untilTurn`): `seatId` wins if it still owns the target city when `turn >= startTurn + turnLimit`; loses immediately if it loses ownership before then.
2. **`capture-city`** (`seatId`, `cityId` or `cityKey`, `byTurn`): `seatId` wins immediately upon owning the target city before `turn > startTurn + turnLimit`; loses when the turn limit expires without capture.
3. **`keep-cities`** (`seatId`, `minCities`, `requiredCapital?: boolean`, `untilTurn`): `seatId` wins if it holds at least `minCities` (and its capital if required) through `startTurn + turnLimit`; loses immediately if it drops below the threshold.
4. **`survive-turns`** (`seatId`, `turns`): `seatId` wins if still living at `startTurn + turns`; loses immediately if eliminated.

### 4.2 Single Fixed Evaluation Point
Scenario goals are evaluated **once per round** in `src/engine/turn/round-phases/finalization.ts`, immediately after:
1. `reconcileCivilizationLiveness`,
2. `turn` advances (`newState.turn = state.turn + 1`), and
3. lapsed diplomacy/pirate records are pruned,

and **before** campaign victory checks (`finalizeDominationVictory`, `finalizeScienceVictory`, `finalizeLegacyVictory`, `finalizeSoloDefeat`).

### 4.3 Deterministic Tie-Break & One-Shot Recording
- Once `state.scenario.phase !== 'active'`, evaluation is a no-op (`outcome` is recorded exactly once).
- If multiple goals resolve on the same turn, tie-break order is deterministic:
  1. Explicit objective completion (`capture-city`) before survival (`hold-city`, `keep-cities`, `survive-turns`),
  2. Living seat before eliminated seat,
  3. Canonical `seats` definition order.

---

## 5. Campaign Victory Interaction & "Keep Playing"

| `state.scenario.phase` | Campaign victories (`domination`, `science`, `legacy`) | `state.gameOver` | UI / Flow |
|---|---|---|---|
| `undefined` (normal campaign) | Active (unchanged) | Set by campaign victories / solo defeat | Unchanged |
| `'active'` | **Paused** (skipped in `finalizationPhase`) | Remains `false` | Goal tracker visible; scenario outcome evaluated each round |
| `'resolved'` | **Paused** until player chooses **Keep playing** | Remains `false` (unless all humans eliminated and player cannot continue) | Results modal shows outcome, medals, **Replay**, **Swap sides**, **Keep playing** |
| `'continued'` | **Re-enabled** immediately on next round | Standard campaign rules apply | Scenario banner archived; world continues as a normal campaign |

---

## 6. Medals & Records (S4 & S8)

- **Bronze:** Win the scenario on the chosen seat.
- **Silver / Gold:** Win the scenario **and** satisfy the scenario's authored secondary predicate (e.g., finish `N` turns early, keep walls above a threshold, keep outlying cities, end all wars by treaty, or stay under a unit-loss budget). Predicates read only persisted `GameState` + `state.scenario.counters`, so save/reload never drifts.
- **Separate Records Store (S8):** Best medal and best score per `(scenarioId, seatId, challenge)` are stored outside campaign save slots (e.g., dedicated localStorage/IndexedDB records key) so deleting or overwriting a campaign save never erases earned medals.

---

## 7. Scheduled Events & AI Integration (S5–S6)

- **Scheduled Events (S5):** Evaluated in a dedicated step inside round processing after turn advance (before scenario goal evaluation). Each event checks its trigger (`turn >= N` or state predicate), skips if `event.id` is already in `firedEventIds`, applies canonical helpers (respecting `.claude/rules/spawn-occupancy.md` for reinforcements), and appends `event.id` to `firedEventIds`.
- **AI Goal Awareness (S6):** Scenario goals feed advisory intent (attack target city, defend target city, urgency from remaining turns) into the existing AI planning layer without scripting moves or peeking through fog of war (`PlayerView` remains enforced).
