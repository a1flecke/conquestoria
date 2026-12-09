---
paths:
  - "src/systems/minor-civ-graduation*"
  - "src/core/round-phases/minor-civ-graduation.ts"
  - "src/systems/diplomacy-war.ts"
  - "src/ui/campaign-setup.ts"
  - "src/ui/hotseat-setup.ts"
  - "src/ui/notification-routes/world-routes.ts"
  - "tests/**/*graduation*"
---

# Balance: City-State Graduation

The rare path by which a city-state becomes a major civilization: gates, numbers, conversion and presentation.

The balance rules are split by subsystem into `.claude/rules/balance-*.md` (#2005).

## City-State Graduation (#497) -- provisional, live only behind an opt-in setting

A rare, deterministic path by which a city-state becomes a major civilization. **PR 1 of the arc ships only the read side**:
`minor-civ-graduation.ts` (a pure eligibility evaluator, score, probability and round planner) over the
`minor-civ-graduation-rules.ts` leaf (the numbers and the reason vocabulary). Only the conversion and the `minor-civ-graduation` round phase
(PR 3, behind `settings.cityStateGraduation`, off by default) call them -- the `minor-civ-graduation-has-one-live-caller` architecture rule
enforces it. The delivered design is this section, the code and its tests (the planning document was deleted when the
last PR landed; git history has it).

**Every number below is provisional** until the arc's campaign validation (the last PR) and owner approval; they live only in
`MINOR_CIV_GRADUATION_TUNING` / `GRADUATION_*` and must not be restated in logic. Difficulty changes **timing, probability and caps
only** -- never what conversion does or what a graduated civilization receives (same split as the minor-civ economy's "Difficulty policy").

| Knob | explorer | standard | veteran | Meaning |
|---|---:|---:|---:|---|
| `minWorldAge` | 4 | 4 | 3 | `resolveWorldAge(state)` must reach this |
| `minAgeTurns` | 150 | 150 | 120 | turns since `MinorCivState.foundedTurn` |
| `populationHeadroom` | 0 | 1 | 2 | population >= `getMinorCivPopulationCeiling - headroom` |
| `minBuildings` | 6 | 5 | 4 | buildings in the city |
| `baseProbability` | 0.03 | 0.04 | 0.06 | chance per cadence turn at score 0 |
| `maxProbability` | 0.06 | 0.08 | 0.12 | chance per cadence turn at score 1 |

- **Cadence:** only on a turn that is a positive multiple of `GRADUATION_CADENCE_TURNS` (50). **At most one** city-state per cadence turn.
- **World gates** (planner, in order): game over; off-cadence; world too young; living majors at the cap (`GRADUATION_MAX_LIVING_MAJORS`:
  small 6, medium 8, large 10; an eliminated civ does not count); a Domination near-win (a living contender that has secured at least one rival
  and has at most one left -- a plain two-civ game is deliberately *not* a near-win).
- **Per-candidate gates** (evaluator, first failure is the reason): missing / destroyed / unknown definition / city missing / city not owned /
  age unknown (a founding turn that is absent, negative, fractional, non-numeric or in the future is never "old enough") / too young /
  population / buildings / at war / member of a forming-or-active coalition / mobilizing-or-recovering posture / league preparing for a threat.
- **Score and probability:** score is trade partners (weight 0.4, cap 3), allied patrons (0.3, cap 2) and regional-compact membership (0.3), each a
  *recorded* fact; probability is linear from `baseProbability` (score 0) to `maxProbability` (score 1), clamped for any input.
- **Determinism:** one draw per eligible candidate from `createSimulationRng(state, { domain: 'minor-civ-graduation', actorId: <full mc id> })`,
  so the same state gives the same plan and a save/reload cannot reroll. No hand-rolled hash, no `Math.random()`.
- **Survival age:** `MinorCivState.foundedTurn` is stamped at placement and camp evolution; schema migration 38 stamps a legacy city-state with the
  load turn, so a campaign saved before this existed starts ageing at the upgrade rather than being treated as ancient.
- **Measured (idle 220-round campaigns, `minor-civ-graduation-characterization.test.ts`):** the first cadence turn a city-state can qualify is
  turn 200, and in 3 of 4 fixtures the tracked city-state was eligible then; 2 of 4 would have selected a graduate. The standard numbers are
  therefore not demonstrably "rare" and must be validated against real campaigns before anything goes live.

- **Conversion (PR 2):** `graduateMinorCiv(state, minorCivId)` (`minor-civ-graduation-conversion.ts`) re-runs the evaluator and the per-game cap
  (`GRADUATION_MAX_PER_GAME`, 3, counted from `Civilization.graduatedFrom` so a later elimination does not free a slot), then writes on a clone and
  returns `{ ok, state, transition }` or a typed denial with copy (`GRADUATION_DENIAL_MESSAGES`); the input is never modified. The civilization is
  `grad-<definitionId>` (unprefixed, so a major), `civType: 'generic'`, definition name and colour, no gold, no research, tech = exactly
  `getMinorCivCompletedTechBand`. The city, its tiles and every living garrison unit change owner in place (nothing created, removed or moved);
  quests, alliances, grievances, coalition and league membership and the economy record are dropped; every other civ gets a relationship entry
  both ways. The record stays as `isDestroyed` + `graduation`, and camp evolution never reuses its definition. The `minor-civ-graduation-integrity`
  assert (in `SAVE_STATE_INVARIANTS`) pins the record/civ pairing both ways. Presentation: PR 6.
- **Contact (PR 4):** the conversion records contact, both ways, between the new civilization and exactly the living majors that had
  *discovered* the city-state (`hasDiscoveredMinorCiv`, judged on the state before conversion), with no first-contact event. Nobody else gains
  contact from the change; they meet it through sight like any civilization. Wars and treaties count as contact evidence elsewhere, so
  nothing may seed a war toward a major that had not discovered the city-state.
- **War carry-over is deliberately absent (PR 4):** the evaluator refuses a city-state with any war (`at-war`), so a graduating city-state
  never has one to carry over, and a `carryOverMinorWar` would be dead code. The conversion still scrubs the old id from every war list.
  If a later decision lets a city-state at war graduate, the carry-over (bilateral, no treachery, vassals dragged, only toward majors that
  had discovered it) is added then, in `diplomacy-war.ts`.

- **Round phase and flag (PR 3):** `minor-civ-graduation` (`src/core/round-phases/minor-civ-graduation.ts`) runs right after `minor-civs`: when
  `isCityStateGraduationEnabled(state)` it asks `planMinorCivGraduations`, converts the one selected city-state with `graduateMinorCiv`, announces
  `minor-civ:graduated` (and each ended alliance) from the returned transition, and returns the new state. `GameSettings.cityStateGraduation`
  is absent on every existing save and on new games, and resolves to `'off'` (decision D7: the default at ship is still open, no UI toggles it yet).
  With the flag off the phase returns the state untouched and enters no seam, so the round-order literals and goldens did not move. The new civ
  is first visited by `per-civ` and the AI scheduler the *next* round, never twice in one; `tests/core/minor-civ-graduation-phase.test.ts` proves
  that count and plays a graduate's first 50 AI rounds with every shared invariant checked each round.

- **Save and reload (PR 5):** the three new fields (`settings.cityStateGraduation`, `MinorCivState.graduation`, `Civilization.graduatedFrom`) are
  optional and every reader tolerates their absence, so no migration and no `SAVE_VERSION` bump: `tests/storage/minor-civ-graduation-save.test.ts`
  proves a save with none of them loads and plays on unchanged. The same file runs a campaign through a graduation turn with a save on either
  side (run N, save, load, continue M equals the uninterrupted run through the real file path) and pins that the load path is a fixed point on a
  graduated game. That test found the one load-time defect: `normalizeMinorCivEconomyState` rebuilt an economy record on every city-state,
  including a graduated one the conversion had emptied on purpose; it now skips a record with `graduation`. The draw cannot be rerolled by a
  reload because it is keyed on the campaign id, the turn and the full city-state id.

- **Who is told (PR 6):** only the majors that had discovered the city-state, judged once on the pre-conversion state. That list
  (`MinorCivGraduationTransition.discovererCivIds`) records contact, rides on `minor-civ:graduated` (`discovererCivIds`), and is
  persisted as `Civilization.graduatedFrom.knownBy` (optional; absent reads as nobody, so no migration). `routeMinorCivGraduated`
  (`world-routes.ts`, registered in the diplomacy registrar) sends one log entry with a map target to each discoverer and nothing to
  anyone else; the diplomacy panel shows "Formerly a city-state" only to a viewer in `knownBy`, so a civ that meets the graduate later
  by sight learns neither. No art, audio or toast was added.

- **Campaign validation (PR 7, flag on):** `tests/simulation/minor-civ-graduation-campaign-<tier>.test.ts` (one file per tier, so the
  CI shards balance, #1934; shared body in `minor-civ-graduation-campaign.ts`, Domination in `minor-civ-graduation-domination.test.ts`) runs 260 rounds of the real `processTurn`
  path with `cityStateGraduation: 'on'` for 6 seeds per tier, in two worlds that are *upper bounds* (idle, peaceful, mature world, every
  city-state ripe), not AI-economy outcomes. The test asserts only the tuning-independent invariants (<= 1 per cadence turn, only on
  cadence turns, <= `GRADUATION_MAX_PER_GAME`, every state valid every round, same seed -> same result) and a Domination check with a
  graduate (it is a living independent rival, nobody is handed a victory by its appearance). `GRADUATION_CAMPAIGN_REPORT=<directory>`
  writes each tier's table to `<directory>/<tier>.json`.
- **Final tuning (PR 7b, owner-approved numbers above).** The first measurement (before retuning) showed a ripe city-state graduating in
  3 of 6 standard and 5-8 of 6 veteran campaigns while explorer never did (its first draw was turn 250). The owner approved: explorer
  `minWorldAge` 5 -> 4 and `minAgeTurns` 200 -> 150 (a first draw at turn 200, so there is some risk on every tier); standard
  probability 0.08-0.15 -> 0.04-0.08; veteran 0.12-0.22 -> 0.06-0.12. **Measured after (medium map, all 4-6 city-states ripe, 6 seeds,
  260 rounds): graduations per game explorer 0,0,0,0,0,1 (mean 0.17); standard 1,1,1,0,0,1 (mean 0.67); veteran 0,2,2,2,0,0 (mean 1.0);
  never more than 2.** Ordering is preserved (veteran > standard > explorer). Difficulty still changes timing, probability and caps only.
- **Opt-in at new game (D7).** The default is still **off** (absent reads as off, saves and unchanged flows play as before). The solo
  setup screen (`campaign-setup.ts`, "City-State Graduation" card, `data-city-state-graduation`) and the hot seat review screen
  (`hotseat-setup.ts`, `data-graduation-option`) send `settingsOverrides.cityStateGraduation`, and creation carries it into
  `settings` (`tests/core/city-state-graduation-new-game.test.ts`). It is chosen once at creation; there is no pause-menu toggle,
  because switching it on mid-campaign changes who the other civilizations are. The hot seat card rewrites the whole override
  object, so a new hot seat override must be added to both of its writers.

**Rule:** a new graduation knob goes in the rules leaf and in this table; a new gate is one reason in `MinorCivGraduationIneligibleReason`
plus its test; nothing but the round phase may call `planMinorCivGraduations` or `graduateMinorCiv` from `src/`.
