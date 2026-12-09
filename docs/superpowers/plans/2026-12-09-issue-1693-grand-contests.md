# Grand Contests Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add repeating, share-scored world contests that give late-game gold a real use for human and AI players,
so the #1693 `gold-hoard` occurrences stop reproducing honestly.

**Architecture:**
- **State:** a new optional `GameState.grandContests` slice. It is ticked by a new `grand-contests` round phase that
  runs on the staged-lifecycle engine.
- **Donating:** one legality function plus one executor, used by the panel and the AI alike.
- **Prizes:** read through one resolver. The yield, happiness and unit-completion paths consume it.
- **Delivery:** three PRs (phases below). Everything stays behind `settings.grandContests`, which is off when absent,
  until Phase 3 flips the default.

**Tech Stack:** TypeScript, Vitest, the repo's `./scripts/dev.sh` / `./scripts/run-with-mise.sh` runners.

**Spec:** `docs/superpowers/specs/2026-12-09-issue-1693-grand-contests-design.md` (read it first; this plan argues
from it).

## Global Constraints

- **Gate:** era floor `8`, plus the contest's own entry tech.
- **Calendar:** window `10` turns, gap `3` turns, repeat cooldown `30` turns, one contest open at a time.
- **Scoring:** medal shares `0.10` / `0.25` / `0.50`. The wealth floor is `10` turns of gross gold income, minimum `1`.
- **Ties:** share desc → raw gold donated desc → last donation turn asc → civId asc. The champion needs at least
  bronze.
- **Prizes:** no gold, science or legacy-victory-progress prizes. Per-civ caps on summed active prizes after fade:
  food `6`, production `6`, happiness `6`, unit XP `20`.
- **Fade:** strength `1` before `halfwayTurn`, `0.5` after, `0` once a later edition of the same contest opens.
  `halfwayTurn` only ever moves later.
- **Visibility:** rivals' bars come only from the round-end `published` snapshot. Your own bar is live. The AI reads
  only `published`.
- **Economic victory:**
  - Donating below the stage-3 treasury threshold while the economic `liveStage >= 2` produces the warning
    `'economic-victory-threshold'`, never a refusal.
  - An AI whose `preferredPath === 'economic'` keeps that threshold in reserve.
- **Name:** the feature is "Grand Contests". No contest may be named "World Fair" or "World's Fair".
- **Determinism** (`.claude/rules/game-systems.md`): no `Math.random`, stable iteration (sorted ids), no
  `structuredClone(state)` on hot paths.
- **Immutable turn processing:** systems return new state; never write `state.x[id] = …`.
- **Hot-seat:** never hard-code `'player'`. Notifications go through `deliver(civId, …)`. Dynamic text uses
  `textContent`.
- **Copy:** every prize description names only effects the code applies (`content-description-honesty.md`).

## Review Focus

1. **A champion's capital is captured, or the champion has no capital at award time.** The award still records;
   `landmarkCityId` is the capital at award, or `undefined`. The landmark stays with the city. The effect stays with
   the winning civ. Pinned in Task 5.
2. **"Reach Silver" must actually reach silver.** Quick-donate amounts use `ceil`, so the resulting share is
   `>= threshold` exactly (share `0.25` is silver, not bronze). Pinned in Tasks 2 and 9.
3. **Two humans in one hot-seat round.** The second human's panel must not show the first human's same-round donation
   for a rival row. Pinned in Task 9.
4. **A civ with zero gross income and an empty treasury enrols.** Wealth is `1`, not `0`, so there is no divide by
   zero, and it can still medal only by donating. Pinned in Task 2.
5. **Save and reload in the middle of a window.** Entrants, `published` and awards survive, and N + M rounds equals an
   uninterrupted run. Pinned in Task 6.

## File Structure

| File | Responsibility |
|---|---|
| `src/core/types/grand-contests.ts` (new) | All persisted contest types |
| `src/core/types.ts` (modify) | `GameState.grandContests?`, `GameSettings.grandContests?` |
| `src/core/types/events-world.ts` (modify) | Four `grand-contest:*` events |
| `src/systems/grand-contests-flag.ts` (new) | `isGrandContestsEnabled(settings)` |
| `src/systems/grand-contest-definitions.ts` (new) | `GRAND_CONTEST_RULES`, `GRAND_CONTEST_DEFINITIONS` roster |
| `src/systems/grand-contest-scoring.ts` (new) | wealth, share, medal, ranking (pure) |
| `src/systems/grand-contest-eligibility.ts` (new) | per-civ entry check |
| `src/systems/grand-contest-calendar.ts` (new) | next contest selection, earliest reopen turn |
| `src/systems/grand-contest-actions.ts` (new) | `canDonateToContest` / `donateToContest`, refusal copy |
| `src/systems/grand-contest-system.ts` (new) | `processGrandContestsTurn` (open, enrol, publish, close, award) |
| `src/systems/grand-contest-prizes.ts` (new) | active prizes, fade, capped civ bonus |
| `src/systems/civ-happiness.ts` (new) | `getCivTotalHappiness` (resources + feast + contest) |
| `src/core/round-phases/grand-contests.ts` (new) | the phase module |
| `src/ai/ai-treasury.ts` (modify) | export `getAITreasuryReserve` |
| `src/ai/ai-grand-contests.ts` (new) | `applyAIGrandContestDonations` |
| `src/systems/legacy-victory-system.ts` (modify) | export `getEconomicStage3TreasuryThreshold` |
| `src/systems/grand-contest-presentation.ts` (new, Phase 2) | viewer-scoped panel view, medal case, trophies |
| `src/ui/grand-contest-panel.ts` (new, Phase 2) | the panel DOM |
| `src/ui/notification-routes/world-routes.ts` (modify, Phase 2) | contest notifications |

---

## Phase 1: core rules and AI (PR 1, flag off)

### Task 1: Types, flag, roster

**Files:**
- Create: `src/core/types/grand-contests.ts`, `src/systems/grand-contests-flag.ts`,
  `src/systems/grand-contest-definitions.ts`
- Modify: `src/core/types.ts` (beside `worldRaces?` ~L2178 and `homelandPicker?` ~L2297),
  `src/core/types/events-world.ts`
- Test: `tests/systems/grand-contest-definitions.test.ts`

**Interfaces (produces):**

```ts
// src/core/types/grand-contests.ts
export type GrandContestId =
  | 'grand-exhibition' | 'harvest-fair' | 'festival-of-flight' | 'polar-expedition' | 'bazaar-gala'
  | 'space-showcase' | 'digital-expo' | 'robot-games' | 'mars-gala';
export type GrandContestMedal = 'bronze' | 'silver' | 'gold';
export type GrandContestEffect =
  | { kind: 'food'; amount: number }        // per city, like a national project civYieldBonus
  | { kind: 'production'; amount: number }  // per city
  | { kind: 'happiness'; amount: number }   // empire-wide, added to civ happiness
  | { kind: 'unit-xp'; amount: number };    // experience on newly completed combat units
export interface GrandContestEntrant {
  civId: string; wealth: number; donated: number; joinedTurn: number; lastDonationTurn: number | null;
}
export interface GrandContestStanding { share: number; medal: GrandContestMedal | null }
export interface ActiveGrandContest {
  id: string;                 // `${contestId}#${edition}`
  contestId: GrandContestId; edition: number; openedTurn: number; closesAfterTurn: number;
  entrants: Record<string, GrandContestEntrant>;
  published: Record<string, GrandContestStanding>;  // round-end snapshot, the only rival view
}
export interface GrandContestAward {
  contestId: GrandContestId; edition: number; civId: string; medal: GrandContestMedal | null; champion: boolean;
  awardedTurn: number; halfwayTurn: number; landmarkCityId?: string;
}
export interface GrandContestState {
  active: Record<string, ActiveGrandContest>;  // at most one entry
  history: Partial<Record<GrandContestId, { lastEdition: number; lastClosedTurn: number }>>;
  awards: GrandContestAward[];
  nextOpenAfterTurn: number;
}
```

- `GameState.grandContests?: GrandContestState`. Absent means none.
- `GameSettings.grandContests?: 'off' | 'on'`. Absent reads as off until Phase 3. Never read the field directly.
- Events in `events-world.ts`:
  - `'grand-contest:opened'` `{ contestId; edition; closesAfterTurn }`
  - `'grand-contest:donated'` `{ civId; contestId; edition; amount }`
  - `'grand-contest:closing-soon'` `{ contestId; edition; turnsLeft: number }`
  - `'grand-contest:closed'` `{ contestId; edition; results: Array<{ civId; medal: GrandContestMedal | null; champion: boolean }> }`
  - No payload may hold a `GameState` (`game-event-buffer.test.ts`).
- `isGrandContestsEnabled(settings: GameSettings | undefined): boolean`
- `GRAND_CONTEST_RULES = { minEra: 8, windowTurns: 10, gapTurns: 3, repeatCooldownTurns: 30, medalShares: { bronze: 0.10, silver: 0.25, gold: 0.50 }, wealthFloorIncomeTurns: 10, stackCaps: { food: 6, production: 6, happiness: 6, 'unit-xp': 20 }, closingSoonTurns: 3 } as const`
- `GRAND_CONTEST_DEFINITIONS: Record<GrandContestId, GrandContestDefinition>`. Each entry has:
  - `{ id; name; icon; entryTechId; rosterOrder; medalEffectKind; medalAmounts: [b, s, g]; championEffect: GrandContestEffect; tagline; landmarkFamily: LegendaryLandmarkFamily }`
  - `tagline` is one kid-readable line.
  - `landmarkFamily` is one of `LEGENDARY_LANDMARK_FAMILIES`.

**The roster** (these values are decisions, not examples):

| rosterOrder | id | name | entryTechId | medal kind, amounts | champion effect |
|---|---|---|---|---|---|
| 1 | grand-exhibition | Grand Exhibition | engineering-exhibition | production 1/2/3 | happiness 2 |
| 2 | harvest-fair | World Harvest Fair | refrigeration | food 1/2/3 | happiness 2 |
| 3 | festival-of-flight | Festival of Flight | aviation | unit-xp 5/10/15 | production 3 |
| 4 | polar-expedition | Great Polar Expedition | polar-operations | production 1/2/3 | unit-xp 15 |
| 5 | bazaar-gala | Great Bazaar Gala | consumer-boom | happiness 1/2/3 | food 3 |
| 6 | space-showcase | Space Showcase | space-exploration | production 1/2/3 | happiness 2 |
| 7 | digital-expo | Digital Expo | cloud-computing | food 1/2/3 | production 3 |
| 8 | robot-games | Robot Games | general-purpose-ai | unit-xp 5/10/15 | happiness 2 |
| 9 | mars-gala | Mars Gala | mars-mission-architecture | happiness 1/2/3 | food 3 |

- [ ] **Step 1: Write the failing test** in `tests/systems/grand-contest-definitions.test.ts`, with these tests:
  - `every entry tech exists in TECH_TREE with era >= GRAND_CONTEST_RULES.minEra`
  - `entry techs are unique and rosterOrder is 1..9 without gaps`
  - `no effect kind is gold or science and every amount is within its stack cap`
  - `medal amounts strictly increase bronze < silver < gold`
  - `no contest name matches /world'?s? fair/i`
  - `isGrandContestsEnabled is false for undefined settings and for 'off', true for 'on'`
- [ ] **Step 2: Run it, expect FAIL** (modules missing): `./scripts/dev.sh test tests/systems/grand-contest-definitions.test.ts`
- [ ] **Step 3: Implement the types, flag, definitions and events as specified above.**
- [ ] **Step 4: Run it, expect PASS.** Also run `./scripts/run-with-mise.sh yarn build`; expect exit 0.
- [ ] **Step 5: Commit** `feat(contests): types, flag and roster (#1693)`

### Task 2: Pure scoring and eligibility

**Files:**
- Create: `src/systems/grand-contest-scoring.ts`, `src/systems/grand-contest-eligibility.ts`
- Test: `tests/systems/grand-contest-scoring.test.ts`, `tests/systems/grand-contest-eligibility.test.ts`

**Interfaces (produces):**
- `computeContestWealth(input: { treasury: number; projectedNetGold: number; grossGoldPerTurn: number; turnsRemaining: number }): number`
  = `Math.max(1, treasury + Math.max(0, projectedNetGold) * turnsRemaining, grossGoldPerTurn * GRAND_CONTEST_RULES.wealthFloorIncomeTurns)`, floored to an integer.
- `getContestShare(entrant: GrandContestEntrant): number` = `donated / wealth`.
- `getMedalForShare(share: number): GrandContestMedal | null`. Thresholds are inclusive (`>=`).
- `getGoldToReachShare(entrant: GrandContestEntrant, share: number): number` = `Math.max(0, Math.ceil(share * wealth) - donated)`.
- `rankContestEntrants(contest: ActiveGrandContest): Array<{ civId: string; share: number; medal: GrandContestMedal | null; champion: boolean }>`
  - Ordered by the Global Constraints tie-break.
  - `champion` is true for exactly the first entry, and only if its medal is non-null.
- `getGrandContestEligibility(state: GameState, civId: string, contestId: GrandContestId): { eligible: true } | { eligible: false; reason: 'eliminated' | 'below-era' | 'missing-tech'; techId: string; minEra: number }`
  - Era comes from `resolveCivilizationEra(civ.techState.completed)`.
  - When both are missing, report `'missing-tech'`.

- [ ] **Step 1: Write the failing tests:**
  - `wealth uses treasury plus positive projected income over the remaining turns`
  - `wealth ignores negative projected income`
  - `wealth is at least ten turns of gross income`: treasury 0, projected −50, gross 120, 10 turns → 1200
  - `wealth is never below 1`: all zero → 1 (Review Focus 4)
  - `share exactly 0.25 is silver, 0.2499 is bronze, 0.0999 is no medal`
  - `getGoldToReachShare rounds up so the resulting share reaches the medal`: wealth 333, silver → 84; `(0 + 84) / 333 >= 0.25` (Review Focus 2)
  - `ranking breaks ties by raw gold, then earlier last donation turn, then civId`
  - `no champion when nobody reached bronze`
  - Eligibility, for spec fidelity (conjunctive gate): `era without tech → missing-tech`, `tech without era → below-era`,
    `both → eligible`, `eliminated civ → eliminated`
- [ ] **Step 2: Run both files, expect FAIL.**
- [ ] **Step 3: Implement the five scoring functions and the eligibility function.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(contests): scoring and eligibility (#1693)`

### Task 3: Donation legality and executor

**Files:**
- Create: `src/systems/grand-contest-actions.ts`
- Modify: `src/systems/legacy-victory-system.ts`; `docs/action-contract-inventory.md` (add the family row)
- Test: `tests/systems/grand-contest-actions.test.ts`

**Interfaces:**
- **Consumes:** Task 1 types and definitions; Task 2 `getGrandContestEligibility`.
- **Produces:**
  - `getEconomicStage3TreasuryThreshold(state: GameState, civId: string): number`, in
    `legacy-victory-system.ts`, built from `computeLegacyThresholds(getLivingOtherMajors(...).length, getLivingMinorIds(state).length).economic.stage3Treasury`.
  - `type DonateRefusal = 'feature-off' | 'no-open-contest' | 'eliminated' | 'below-era' | 'missing-tech' | 'not-yet-entered' | 'invalid-amount' | 'insufficient-gold'`
  - `type DonateWarning = 'economic-victory-threshold'`
  - `canDonateToContest(state: GameState, civId: string, amount: number): { ok: true; contestId: GrandContestId; warnings: DonateWarning[] } | { ok: false; reason: DonateRefusal }`
  - `donateToContest(state: GameState, civId: string, amount: number, bus: EventBus): { ok: true; state: GameState } | { ok: false; reason: DonateRefusal }`
  - `GRAND_CONTEST_REFUSAL_COPY: Record<DonateRefusal, string>` and `GRAND_CONTEST_WARNING_COPY: Record<DonateWarning, string>`
  - `'not-yet-entered'`: eligible this turn, enrolled at round end. Copy: "You can join at the end of this turn."

**Rules:**
- `amount` must be a positive integer.
- Gold leaves immediately: `civ.gold -= amount`, `entrant.donated += amount`, `entrant.lastDonationTurn = state.turn`.
- The executor re-runs `canDonateToContest` before its first write and emits `grand-contest:donated` from its result.
- It never touches `published`.
- The warning fires when `evaluateLegacyPath(state, civId, 'economic').liveStage >= 2` and
  `civ.gold - amount < getEconomicStage3TreasuryThreshold(state, civId)`.

- [ ] **Step 1: Write the failing tests:**
  - `refuses with feature-off when the flag is off`
  - `refuses no-open-contest`
  - `refuses not-yet-entered for an eligible civ without an entrant record`
  - `refuses below-era / missing-tech` (gate negatives)
  - `refuses invalid-amount for 0, -5, 2.5`
  - `refuses insufficient-gold for more than the treasury`
  - `donating debits the treasury exactly and raises donated and lastDonationTurn`
  - `donating does not change published`
  - `warns but allows when the donation would drop an economic stage-2 civ below the stage-3 treasury`
  - `no warning for a civ at economic stage 1`
  - `emits grand-contest:donated exactly once per successful donation and never on refusal`
  - `every DonateRefusal and DonateWarning has non-empty copy` (exhaustive `Record`)
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement the legacy helper, the two functions and the copy maps. Add the inventory row.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(contests): donation contract (#1693)`

### Task 4: Calendar and the round phase

**Files:**
- Create: `src/systems/grand-contest-calendar.ts`, `src/systems/grand-contest-system.ts`,
  `src/core/round-phases/grand-contests.ts`
- Modify: `src/core/round-phases/types.ts` (add `'grand-contests'` to `RoundPhaseId`),
  `src/core/round-phases/index.ts` (insert `grandContestsPhase` between `economyPhase` and `finalizationPhase`; extend
  the header's ordering note: it reads the treasury the economy just settled), `tests/core/round-phase-order.test.ts`
  (add `['grand-contests', ['processGrandContestsTurn']]` before `finalization`)
- Test: `tests/systems/grand-contest-system.test.ts`, `tests/systems/grand-contest-calendar.test.ts`

**Interfaces:**
- **Consumes:** Tasks 1 and 2; `runStagedLifecycleTurn` (`staged-lifecycle-engine.ts`); `calculateCivEconomy`
  (`economy-system.ts`); `getCapitalCityId` or its existing equivalent (grep; do not add a second one).
- **Produces:**
  - `selectNextContest(state: GameState): GrandContestId | null`
    - Candidates: contests where at least one living major is eligible and that are off cooldown
      (`!history || state.turn >= lastClosedTurn + repeatCooldownTurns`).
    - Order: never-run first, by `rosterOrder`, then oldest `lastClosedTurn`, ties by `rosterOrder`.
  - `getEarliestReopenTurn(state: GameState, contestId: GrandContestId): number`. The algorithm is below.
  - `processGrandContestsTurn(state: GameState, bus: EventBus): GameState`. It returns `state` unchanged (same
    object) when the flag is off.

**`getEarliestReopenTurn` algorithm:**
```
cooldownTurn = history[contestId].lastClosedTurn + repeatCooldownTurns
queue        = unlocked contests (≥1 living major eligible), in selectNextContest order, ignoring cooldown
slotStart    = active contest ? active.closesAfterTurn + gapTurns : max(nextOpenAfterTurn, state.turn + 1)
position     = index of contestId in queue (or queue.length if absent)
return max(cooldownTurn, slotStart + position * (windowTurns + gapTurns))
```

**`processGrandContestsTurn` order:** `state.turn` is the round just completed; the finalization phase advances it
afterwards. It initializes `grandContests` to `{ active: {}, history: {}, awards: [], nextOpenAfterTurn: 0 }` on
first use.
1. **Tick the active contest** with `runStagedLifecycleTurn`:
   - Enrol newly eligible civs with
     `wealth = computeContestWealth({ treasury: civ.gold, projectedNetGold, grossGoldPerTurn, turnsRemaining: closesAfterTurn - state.turn })`
     from `calculateCivEconomy`.
   - Set `published` to every entrant's current standing.
   - If `closesAfterTurn - state.turn === closingSoonTurns`, emit `closing-soon`.
   - If `state.turn >= closesAfterTurn`:
     - rank the entrants;
     - append one award per entrant whose medal is non-null, with `halfwayTurn` computed as below;
     - the champion's award gets `landmarkCityId` = its capital id at this moment, or `undefined`;
     - set history to `{ lastEdition: edition, lastClosedTurn: state.turn }`;
     - set `nextOpenAfterTurn = state.turn + gapTurns`;
     - emit `closed`;
     - drop the record.
2. **Push fades later.** For every award still in force, set
   `halfwayTurn = max(halfwayTurn, awardedTurn + floor((getEarliestReopenTurn - awardedTurn) / 2))`.
3. **Open the next contest.** If no contest is active and `state.turn >= nextOpenAfterTurn`, `selectNextContest`.
   If one is chosen:
   - create it with `edition = (history.lastEdition ?? 0) + 1`, `openedTurn = state.turn`,
     `closesAfterTurn = state.turn + windowTurns`;
   - enrol the eligible civs with `turnsRemaining = windowTurns`;
   - publish;
   - emit `opened`.

- [ ] **Step 1: Write the failing tests:**
  - **Calendar:**
    - `opens the first eligible contest once one civ meets its gate`
    - `opens nothing when no civ is eligible`
    - `opens nothing during the gap`
    - `never opens a second contest while one is active`
    - `a lone unlocked contest waits out the 30-turn cooldown before edition 2`
    - `least-recently-run contest opens next, never-run first`
    - `getEarliestReopenTurn grows when another contest unlocks`
  - **System:**
    - `enrols late-eligible civs at round end with wealth from that moment`
    - `wealth never changes after enrolment`
    - `published updates only in the phase, not on donation`
    - `emits closing-soon exactly once, three turns before close`
    - `close awards medals, one champion, history, and gap`
    - `champion without a capital gets an award with no landmarkCityId` (Review Focus 1)
    - `halfwayTurn never decreases across rounds`
    - `flag off returns the same state object and emits nothing`
  - **Phase order:** update the literal and run `./scripts/dev.sh test tests/core/round-phase-order.test.ts tests/core/round-phases-structure.test.ts`.
    With the flag off the digests must not change; do **not** run `UPDATE_1239_REFERENCE`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement the calendar, the system and the phase module** (`export const grandContestsPhase: RoundPhase = { id: 'grand-contests', run }`, which calls only `processGrandContestsTurn`).
- [ ] **Step 4: Run, expect PASS**, including both round-phase tests unchanged except for the new literal.
- [ ] **Step 5: Commit** `feat(contests): calendar and round phase (#1693)`

### Task 5: Prizes, fade and wiring into yields, happiness and units

**Files:**
- Create: `src/systems/grand-contest-prizes.ts`, `src/systems/civ-happiness.ts`
- Modify:
  - `src/core/round-phases/per-civ/city-production.ts`: add `contestBonus` to `CityYieldContext`, and its food and
    production into the `yields` sums beside `npCivBonuses`.
  - `src/systems/faction-system.ts` (~L84), `src/ui/city-panel-helpers.ts` (~L94), `src/ui/city-overview-panel.ts`
    (~L46): replace the inline `resources + feast` sum with `getCivTotalHappiness`.
  - `src/systems/unit-production-completion.ts` (~L90): add `getGrandContestCivBonus(state, owner)['unit-xp']` to a
    newly completed combat unit's `experience`, using the function's existing combat-unit predicate.
- Test: `tests/systems/grand-contest-prizes.test.ts`, `tests/systems/civ-happiness.test.ts`,
  `tests/systems/unit-production-completion.test.ts` (extend)

**Interfaces:**
- **Produces:**
  - `getGrandContestPrizeStrength(state: GameState, award: GrandContestAward): 0 | 0.5 | 1`
    - `0` if a later edition of `award.contestId` has opened (history `lastEdition > award.edition`, or an active
      contest of that id with a higher edition).
    - `1` if `state.turn < award.halfwayTurn`.
    - `0.5` otherwise.
  - `getActiveGrandContestPrizes(state: GameState, civId: string): Array<{ award: GrandContestAward; effect: GrandContestEffect; strength: 0.5 | 1 }>`
    - Includes the medal effect when `award.medal`, at `medalAmounts[tier]`.
    - Includes `championEffect` when `award.champion`.
  - `getGrandContestCivBonus(state: GameState, civId: string): Record<GrandContestEffect['kind'], number>`
    - Sum `amount × strength` per kind, `Math.floor` per kind, clamp to `stackCaps`.
    - All zeros when the flag is off or the civ is eliminated.
  - `getCivTotalHappiness(state: GameState, civId: string): number` = `getCivHappinessFromResources` + feast (2 while
    `feastUntilTurn > turn`) + contest happiness.
  - Leave `gold-bonuses.ts` on raw resource happiness: luxury tech gold is about resources by design. Switch
    `hud-controller.ts:279` only if its label means total happiness.

- [ ] **Step 1: Write the failing tests:**
  - `a gold medallist gets the gold medal amount, not bronze + silver + gold`
  - `a champion gets the champion effect and its medal effect`
  - `strength is 1 before halfwayTurn, 0.5 after, 0 once the next edition opens`
  - `half strength floors (happiness 1 × 0.5 → 0)`
  - `summed prizes clamp at the stack caps (food 6, production 6, happiness 6, unit-xp 20)`
  - `a captured landmark city does not move the effect: the winning civ keeps it, the captor gets none` (Review Focus 1)
  - `getCivTotalHappiness = resources + feast + contest`
  - `city yields include contest food and production per city`, with the national-project-style per-city semantics
  - `a combat unit completed by production or rush-buy gets contest unit XP; a settler does not`
  - `flag off: zero bonus everywhere`
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement the prizes and happiness modules and the three wirings.**
- [ ] **Step 4: Run the new tests plus `./scripts/dev.sh test tests/systems/unit-production-completion.test.ts tests/systems/faction-system.test.ts`, expect PASS.**
- [ ] **Step 5: Commit** `feat(contests): prizes, fade and yield/happiness/XP wiring (#1693)`

### Task 6: Saves, elimination and invariants

**Files:**
- Modify:
  - `tests/storage/save-persisted-shape-ratchet.test.ts`: `ADDITIVE_WITHOUT_MIGRATION` gets `grandContests` and
    `settings.grandContests`, each with a reason. Regenerate with `UPDATE_PERSISTED_SHAPE=1`.
  - `tests/storage/new-game-completeness.test.ts`: assert absence behaves identically.
  - `tests/helpers/eliminated-civ-areas.ts`: classify `grandContests` as `teardown`. The `why` notes that awards are
    kept as chronicle but are inert for an eliminated civ.
  - The `eliminateCivilization` teardown: drop the civ's entrant and `published` row from any active contest.
  - `tests/helpers/save-state-invariants.ts`: add `grand-contest-integrity`:
    - at most one active contest;
    - every entrant and award names an existing civ;
    - `published` keys ⊆ entrant keys;
    - every entrant has `donated >= 0` and `wealth >= 1`.
- Test: `tests/storage/grand-contest-save-continuity.test.ts`

- [ ] **Step 1: Write the failing tests:**
  - `a save with no grandContests key loads and plays a turn with the flag on, creating the empty calendar`
  - `mid-window save → load preserves entrants, published and awards` (Review Focus 5)
  - `N rounds → save → load → M rounds equals N+M uninterrupted` (`assertSimulationEquivalent`)
  - `eliminating an entrant removes it from the active contest and keeps its past awards`
  - `grand-contest-integrity fails for two active contests and for a published row with no entrant` (earned control)
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement the teardown and invariant, regenerate the shape snapshot, add the additive entries.**
- [ ] **Step 4: Run** `./scripts/dev.sh test tests/storage tests/helpers/save-state-invariants.test.ts`, **expect PASS.**
- [ ] **Step 5: Commit** `feat(contests): save compatibility, elimination, invariant (#1693)`

### Task 7: AI donations

**Files:**
- Create: `src/ai/ai-grand-contests.ts`
- Modify:
  - `src/ai/ai-treasury.ts`: extract and export
    `getAITreasuryReserve(state: GameState, civId: string): number` = `totalMaintenanceFor × RESERVE_ROUNDS + getAiCrisisRemedyReserve`.
    `applyAIGoldSpending` uses it and its behaviour is unchanged.
  - `src/ai/basic-ai.ts:1180`: call `applyAIGrandContestDonations` right after `applyAIGoldSpending`.
- Test: `tests/ai/ai-grand-contests.test.ts`, `tests/ai/ai-treasury.test.ts` (must stay green unchanged)

**Interfaces:**
- **Consumes:** `canDonateToContest` / `donateToContest` (Task 3), `getGoldToReachShare` / `getMedalForShare`
  (Task 2), `evaluateAILegacyPlan`, `getEconomicStage3TreasuryThreshold`.
- **Produces:** `applyAIGrandContestDonations(state: GameState, civId: string, bus: EventBus): GameState`

**Decision rule** (deterministic, difficulty-invariant):
1. **Leave** if no open contest or no entrant record for the civ.
2. **Spare gold:**
   `spare = civ.gold − getAITreasuryReserve − (evaluateAILegacyPlan(state, civId)?.preferredPath === 'economic' ? getEconomicStage3TreasuryThreshold(state, civId) : 0)`.
   Stop if `spare <= 0`.
3. **Ambition**, from personality traits (same source as `evaluateAILegacyPlan`):
   - trader or diplomatic → gold (`0.50`);
   - aggressive → bronze (`0.10`);
   - otherwise → silver (`0.25`).
4. **Champion chase:** `leader` = the highest `published` share among *other* entrants. If
   `leader + 0.01 > ambition` and `getGoldToReachShare(entrant, min(1, leader + 0.01)) <= spare`, the target becomes
   `min(1, leader + 0.01)`.
5. **Donate:**
   - `need = getGoldToReachShare(entrant, target)`.
   - If `need <= spare`, donate `need`.
   - Otherwise donate the largest amount `<= spare` that reaches a higher medal than the civ holds now. If none
     exists, donate nothing this turn.
6. **Always** go through `donateToContest`. Never read `entrant.donated` of another civ, only `published`.

- [ ] **Step 1: Write the failing tests:**
  - `a trader with spare gold donates exactly enough for gold`
  - `an aggressive AI stops at bronze`
  - `keeps the maintenance and crisis-cure reserve`
  - `an AI pursuing the economic path keeps the stage-3 treasury`
  - `chases the champion when it can beat the published leader`
  - `ignores a rival's same-round donation not yet published` (Global Constraints; parity with Review Focus 3)
  - `does nothing without an entrant record or with the flag off`
  - `uses donateToContest`: spy on the executor; never write gold directly
  - `rush-buy spending still runs first and is unchanged`: the existing `ai-treasury.test.ts` passes
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement the AI module, the reserve extraction and the basic-ai call.**
- [ ] **Step 4: Run** `./scripts/dev.sh test tests/ai/ai-grand-contests.test.ts tests/ai/ai-treasury.test.ts`, **expect PASS.** Then run
  `./scripts/dev.sh verify-impact` and every required check it lists, including the build, the durable suite and the
  perf budgets. If `tests/perf/algorithmic-budgets.test.ts` moves, regenerate with `UPDATE_PERF_BASELINE=1` and write
  a one-line reason per number in the PR body.
- [ ] **Step 5: Commit** `feat(contests): AI donations (#1693)`
- [ ] **Step 6: Diagnostic campaign (optional, recommended before opening PR 1).** Run `lh-late-era-medium` with the
  flag forced on for the run only, via a local scenario override that is not committed:
  `./scripts/run-with-mise.sh yarn test:ai-long -- -t lh-late-era-medium`.
  - **Record:** contests opened, AI donations per civ, medals, and the `gold-hoard` findings against the registry.
  - **Put** the numbers in the PR body.
  - **Do not** edit `known-campaign-gaps.ts` in Phase 1: the flag is off on `main`.
- [ ] **Step 7: Open PR 1.**
  - **Title:** "Grand Contests Phase 1: core rules and AI (flag off)". Branch from this worktree; use
    `./scripts/pr-body.sh`.
  - **Out of scope:** Phases 2–3.
  - **"Why this is safe to merge partial":** no player-visible surface, and the flag is off when absent.

---

## Phase 2: player surfaces (PR 2, flag still off by default)

### Task 8: Viewer-scoped presentation

**Files:**
- Create: `src/systems/grand-contest-presentation.ts`
- Test: `tests/systems/grand-contest-presentation.test.ts`, `tests/systems/grand-contest-viewer-safety.test.ts`

**Interfaces (produces):**
```ts
export interface GrandContestRowView {
  civId: string | null; name: string; color: string | null; isViewer: boolean;
  share: number; medal: GrandContestMedal | null; donated: number | null; // donated only for the viewer
}
export interface GrandContestPanelView {
  contestName: string; icon: string; editionLabel: string; tagline: string; turnsLeft: number;
  prizes: { bronze: string; silver: string; gold: string; champion: string };
  rows: GrandContestRowView[];                        // viewer's own row first, then published order
  viewerStatus:
    | { kind: 'entrant'; options: Array<{ label: string; amount: number; warnings: DonateWarning[] }> }
    | { kind: 'joins-at-turn-end' }
    | { kind: 'locked'; reasonText: string };         // e.g. "Unlocks with Aviation" / "Unlocks in Era 8"
}
export function buildGrandContestPanelView(state: GameState, viewerId: string): GrandContestPanelView | null;
export function buildGrandContestMedalCase(state: GameState, viewerId: string): Array<{ contestName: string; editionLabel: string; medal: GrandContestMedal | null; champion: boolean; turn: number }>;
```

**Rules:**
- **Rows:**
  - The viewer's row reads the live entrant.
  - Every other row reads `published`.
  - An unmet civ shows as `"Unknown civilization"` with `civId: null` and `color: null`.
  - Colours pass `sanitizeHexColor`.
- **Edition label:** ordinal, e.g. "3rd edition".
- **Prize text:** generated from the effect data, never hand-written. Examples: "+2 production in every city",
  "+2 happiness", "New combat units start with +10 experience".
- **Quick-donate options:**
  - "Reach Bronze/Silver/Gold: N gold" for each tier above the viewer's current tier, with `N = getGoldToReachShare`.
  - Only options the viewer can afford are shown.
  - Each option carries its `canDonateToContest` warnings.

- [ ] **Step 1: Write the failing tests:**
  - `viewer row is live, rival rows come from published`
  - `a second hot-seat human does not see the first's same-round donation on the rival row` (Review Focus 3)
  - `unmet rivals are anonymous`
  - `locked viewer sees "Unlocks with <tech name>"`, and the era text when only the era is missing
  - `quick options reach the medal exactly` (Review Focus 2) `and omit unaffordable tiers`
  - `prize text matches effect data for every roster entry` (honesty)
  - **Viewer safety:** `expectViewerSafety`/`expectHotSeatDifferential` over the panel view. An unearned change
    (another seat's live `donated`) must not move the projection; an earned one (round-end publish) must.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement the two builders.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(contests): viewer-scoped panel view (#1693)`

### Task 9: Panel, HUD badge, panel registry

**Files:**
- Create: `src/ui/grand-contest-panel.ts`
- Modify:
  - `src/app/bootstrap.ts` `panelRegistry`: add `grandContest: { domId: 'grand-contest-panel', group: 'main', open: () => panelActions.openGrandContestPanel() }`.
  - The panel-actions controller that owns world panels (`world-threat-panel-actions-controller.ts`): add
    `openGrandContestPanel()`; wire it in `panel-actions-controller.ts`.
  - `src/app/controllers/hud-controller.ts`: add a badge showing the contest icon and turns left, only while
    `isGrandContestsEnabled` and a contest is open.
  - **Before writing the badge, check #1932's current shell** (`src/ui/game-shell.ts`) and place the badge where that
    shell puts world-status indicators.
- Test: `tests/ui/grand-contest-panel.test.ts`, `tests/app/turn-flow-veil-teardown.test.ts` (must stay green)

**Interfaces:**
- **Consumes:** `buildGrandContestPanelView`, `donateToContest`, `GRAND_CONTEST_REFUSAL_COPY`,
  `GRAND_CONTEST_WARNING_COPY`.
- **Produces:**
  `createGrandContestPanel(container: HTMLElement, view: GrandContestPanelView, callbacks: { onDonate(amount: number): void; onClose(): void }): HTMLElement`

**Panel contract:**
- One bar per row, with bronze, silver and gold tick marks at 10%, 25% and 50%.
- Turns left, the prize list, the quick-donate buttons and a custom-amount input.
- A warning option needs a second tap to confirm, showing the warning copy.
- A refusal shows its copy in the panel.
- A successful donation refreshes the panel with the viewer's bar moved and publishes through the normal session
  commit. Use `commit`; never `setStateWithoutRefresh`.
- All dynamic text uses `textContent`.

- [ ] **Step 1: Write the failing tests:**
  - `renders a bar per row with medal ticks`
  - `quick donate calls onDonate with the exact amount`
  - `custom amount rejects non-integers with the invalid-amount copy`
  - `warning option needs a confirm tap`
  - `locked viewer sees the unlock text and no donate controls`
  - `HUD badge shows only while a contest is open and the flag is on`
  - `the panel closes on hot-seat handoff`: registry-driven, so the veil-teardown test passes
  - `real entry path`: the badge click opens the panel through `panelActions`
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement the panel, the registry entry, the opener and the badge.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(contests): contest panel and HUD badge (#1693)`

### Task 10: Notifications, ceremony, medal case

**Files:**
- Modify:
  - `src/ui/notification-routes/world-routes.ts`: add `routeGrandContestOpened`, `routeGrandContestClosingSoon` and
    `routeGrandContestClosed`. Recipients: every living major civ, via `deliver(civId, …)`, with turn numbers in the
    log entry.
  - `src/app/controllers/ceremony-coordinator.ts`: a medal or champion ceremony for each human recipient of
    `grand-contest:closed`, through the existing big-moment queue.
  - `src/ui/hall-of-fame-panel.ts`: a "Grand Contests" section from `buildGrandContestMedalCase` for the viewer.
- Test: `tests/ui/notification-routes/world-routes.test.ts` (extend), `tests/app/controllers/ceremony-coordinator.test.ts`
  (extend), `tests/ui/hall-of-fame-panel.test.ts` (extend), `tests/app/ceremony-handoff-viewer-safety.test.ts` (must
  stay green)

**Copy** (exact text; final polish allowed in Phase 3):
- Opened: "The ‹name› has begun! Give gold over the next 10 turns to win medals."
- Closing soon: "3 turns left in the ‹name›."
- Closed, as champion: "You won the ‹name›! A trophy now stands in ‹city›."
- Closed, as medallist: "You earned ‹Medal› in the ‹name›."
- Closed, otherwise: "‹Champion name or 'Unknown civilization'› won the ‹name›."

- [ ] **Step 1: Write the failing tests:**
  - `opened notifies every living major once`
  - `closed tells each civ its own result`
  - `a rival champion unmet by the viewer is "Unknown civilization"`
  - `ceremony queues only for human medallists and never crosses a hot-seat handoff`
  - `medal case lists the viewer's awards in turn order`
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Then run `./scripts/dev.sh verify-impact` and every required check it lists.
- [ ] **Step 5: Commit** `feat(contests): notifications, ceremony, medal case (#1693)`
- [ ] **Step 6: Open PR 2.**
  - **Title:** "Grand Contests Phase 2: player surfaces (flag off)".
  - **"Why this is safe to merge partial":** every surface is gated by `isGrandContestsEnabled`, which is off when
    absent. Out of scope: Phase 3.
  - Screenshot the panel at `deviceScaleFactor: 2` with the flag forced on in a local game, and attach it.

---

## Phase 3: trophies and launch (PR 3)

### Task 11: Trophy landmarks on the map

**Files:**
- Modify: `src/systems/grand-contest-presentation.ts` (add the trophy entries); the renderer layer that draws
  `getLegendaryWonderMapEntries` (find its consumer under `src/renderer/` and draw contest trophies in the same layer
  with the same family/variant/motif drawing).
- Test: `tests/systems/grand-contest-presentation.test.ts` (extend), the matching renderer test (extend)

**Interfaces (produces):**
`getGrandContestTrophyMapEntries(state: GameState, viewerId: string): Array<{ cityId: string; coord: HexCoord; family: LegendaryLandmarkFamily; label: string }>`
- One entry per champion award with a `landmarkCityId` whose city still exists.
- `label` reads "‹name›, ‹edition›".
- Only for cities the viewer has discovered (same rule as legendary landmarks).

- [ ] **Step 1: Write the failing tests:**
  - `one trophy per champion award, labelled with the edition`
  - `a trophy stays on its city after capture`
  - `undiscovered cities show no trophy`
  - `the renderer draws an entry`
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(contests): trophy landmarks (#1693)`

### Task 12: Launch, full verification, registry, docs lifecycle

**Files:**
- Modify:
  - `src/systems/grand-contests-flag.ts`: absent → **on**. Update the settings comment to say so, and that saves made
    before the feature join in (spec §5 "Always on").
  - `tests/simulation/long-horizon/known-campaign-gaps.ts` and `known-gap-owners.json`, by the ratchet's rule.
  - `docs/docs-lifecycle-manifest.json`: delete the plan and spec entries and list them under `deleted` as
    `delivered-stale`.
  - Promote durable decisions into code comments in `grand-contest-definitions.ts` and `grand-contest-system.ts`:
    why scoring is by share, why standings are published at round end, and why prizes fade at the next edition.
- Test: the existing flag test (flip its expectation), the full suites below

- [ ] **Step 1: Flip the flag test** to `undefined → true`, `'off' → false`. **Run it, expect FAIL.** Then flip the
  default. **Run, expect PASS.**
- [ ] **Step 2: Round-phase digests.** The default flip is an intended behaviour change, so run
  `UPDATE_1239_REFERENCE=1 ./scripts/dev.sh test tests/core/round-phase-order.test.ts` and say so in the PR body.
  Regenerate perf baselines only if they move, with a reason per number.
- [ ] **Step 3: Full verification.** Run `./scripts/dev.sh verify-impact`, every required check, `./scripts/run-with-mise.sh yarn build`,
  and `./scripts/run-with-mise.sh yarn test:durable`. Then check `yarn test:durable:status`; expect a pass for this
  HEAD.
- [ ] **Step 4: Campaign matrix at the final SHA.**
  - **Run:** `./scripts/run-with-mise.sh yarn verify:launch ai-long`, then confirm with
    `./scripts/dev.sh ai-long-status`. If it must be split, run every scenario at the same SHA, then
    `CAMPAIGN_RATCHET_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run --config vitest.long-horizon.config.ts tests/simulation/long-horizon/campaign-artifact-ratchet.test.ts`.
  - **Report:** `lh-late-era-medium` and `lh-veteran-large` explicitly: contests opened, donations, medals per civ,
    and the `gold-hoard` findings.
- [ ] **Step 5: Reconcile the registry.**
  - Delete each #1693 `gold-hoard` occurrence that no longer reproduces. Never widen a budget.
  - If one remains, attach a decision-point trace showing every legal contest donation and rush-buy was made, and
    re-scope it with the observed streak.
  - Run `./scripts/dev.sh known-gap-owners-refresh` and `./scripts/dev.sh test tests/scripts/known-campaign-gap-registry.test.ts`.
- [ ] **Step 6: Docs lifecycle.** Delete the plan and spec files, update the manifest, and run
  `node scripts/docs-lifecycle.mjs check`; expect `docs lifecycle ok`.
- [ ] **Step 7: Commit** `feat(contests): launch Grand Contests (#1693)` and **open PR 3.**
  - It closes #1693 only if the registry no longer names #1693; `./scripts/pr-body.sh check` enforces this.
  - Attach the before/after `gold-hoard` table and the SHA-bound verification.
