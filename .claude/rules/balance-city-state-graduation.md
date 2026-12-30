---
paths:
  - "src/domain/minor-civs/minor-civ-graduation*"
  - "src/engine/turn/round-phases/minor-civ-graduation.ts"
  - "src/domain/diplomacy/diplomacy-war.commands.ts"
  - "src/adapters/ui/campaign-setup.ts"
  - "src/adapters/ui/hotseat-setup.ts"
  - "src/application/notification-routes/world-routes.ts"
  - "tests/**/*graduation*"
---
# Balance: City-State Graduation

The rare path by which a city-state becomes a major civilization (#497), live only behind the opt-in
`settings.cityStateGraduation` (absent reads as `'off'`). Values: `docs/balance-knobs.md` → "City-state graduation",
generated from `MINOR_CIV_GRADUATION_TUNING` / `GRADUATION_*` (never restate one here or in logic). The arc's history and
the measurements behind the owner-approved tuning: `docs/rules-rationale/balance-city-state-graduation.md`.

## City-State Graduation (#497)

**Modules.** `minor-civ-graduation-rules.ts` (numbers and the reason vocabulary) ← `minor-civ-graduation.ts` (pure
evaluator, score, probability, round planner) ← `minor-civ-graduation-conversion.ts` (`graduateMinorCiv`) ← the
`minor-civ-graduation` round phase, right after `minor-civs`. Nothing else in `src/` calls `planMinorCivGraduations` or
`graduateMinorCiv` (architecture rule `minor-civ-graduation-has-one-live-caller`).

- **Difficulty changes timing, probability and caps only**, never what conversion does or what a graduate receives.
- **Planner:** only on cadence turns, **at most one** city-state per cadence turn; world gates in order (game over,
  off-cadence, world too young, living majors at the map-size cap, a Domination near-win). A plain two-civ game is
  deliberately not a near-win.
- **Evaluator:** the first failing per-candidate gate is the reason. A founding turn that is absent, negative,
  fractional, non-numeric or in the future is never "old enough". **A new gate is one
  `MinorCivGraduationIneligibleReason` plus its test.**
- **Score** uses only *recorded* facts (trade partners, allied patrons, compact membership); probability is linear between
  the tier's bounds and clamped for any input.
- **Determinism:** one draw per eligible candidate from
  `createSimulationRng(state, { domain: 'minor-civ-graduation', actorId: <full mc id> })`, so a reload cannot reroll.
- **Age:** `MinorCivState.foundedTurn` is stamped at placement and camp evolution; migration 38 stamps legacy city-states
  with the load turn.
- **Conversion** re-runs the evaluator and the per-game cap (counted from `Civilization.graduatedFrom`, so a later
  elimination frees no slot), writes on a clone and returns `{ ok, state, transition }` or a typed denial
  (`GRADUATION_DENIAL_MESSAGES`). The new civ `grad-<definitionId>` gets no gold, no research and exactly
  `getMinorCivCompletedTechBand`; the city, its tiles and living garrison change owner in place; minor-civ-only records
  are dropped; every civ gets a relationship both ways; the old record stays `isDestroyed` + `graduation` and its
  definition is never reused. `minor-civ-graduation-integrity` (`SAVE_STATE_INVARIANTS`) pins the pairing.
- **Contact and audience:** only the living majors that had *discovered* the city-state (judged before conversion,
  `discovererCivIds`, persisted as `graduatedFrom.knownBy`) gain contact and are told; no first-contact event. The
  "Formerly a city-state" label shows only to a viewer in `knownBy`.
- **No war carry-over:** a city-state at war is ineligible, so none exists to carry. If that changes, add a bilateral
  carry-over toward discoverers only, in `diplomacy-war.ts`.
- **The round phase** with the flag off returns the state untouched. A graduate is first visited by `per-civ` and the AI
  scheduler the *next* round, never twice in one (`minor-civ-graduation-phase.test.ts`).
- **Saves:** the new fields are optional and every reader tolerates their absence, so no migration
  (`minor-civ-graduation-save.test.ts`, including save/reload across a graduation turn).
  `normalizeMinorCivEconomyState` skips a record with `graduation`.
- **Campaign validation** (`minor-civ-graduation-campaign-<tier>.test.ts`, one file per tier) asserts only
  tuning-independent invariants: ≤ 1 per cadence turn, only on cadence turns, ≤ the per-game cap, valid state every
  round, same seed → same result, and no victory handed out by a graduate's appearance.
- **Opt-in at new game only:** solo setup (`data-city-state-graduation`) and hot seat review (`data-graduation-option`)
  set `settingsOverrides.cityStateGraduation`; there is no mid-campaign toggle. The hot seat card rewrites the whole
  override object, so a new hot seat override is added to both of its writers.

**Rule:** a new graduation knob goes in the rules leaf and `tests/helpers/balance-knobs-report.ts`, and
`docs/balance-knobs.md` is regenerated.
