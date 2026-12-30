---
paths:
  - "src/domain/minor-civs/minor-civ-*.ts"
  - "src/engine/turn/round-phases/minor-civ*"
  - "src/adapters/storage/save-manager.ts"
  - "tests/systems/minor-civ-*"
  - "tests/systems/helpers/minor-civ-*"
  - "tests/systems/helpers/pacing-reference-economy.ts"
---
# Balance: Minor-Civ (City-State) Economy

City-state production, unit caps, posture, population ceiling, era advancement and the emergency levy (#950).
Graduation: `balance-city-state-graduation.md`. Values: `docs/balance-knobs.md` (generated; never restate one here).
The full reasoning behind each rule: `docs/rules-rationale/balance-minor-civ-economy.md`.

## Minor-Civ Economy (#950)
- **A new knob** (cap, multiplier, interval, cost, cooldown, threshold) lives in an exported tuning table
  (`MINOR_CIV_ECONOMY_TUNING`, `MINOR_CIV_COALITION_TUNING`, `MINOR_CIV_LEAGUE_RULES`,
  `MINOR_CIV_POPULATION_CEILING_BY_ERA_BAND`), and `docs/balance-knobs.md` is regenerated in the same PR.
- `pendingSpawnMaxAttempts` bounds retries of a produced unit with no legal spawn tile; after it the spawn is dropped.

### Regional compact peaceful preference (#496)
- `peacefulScoreBonus` and `defenseScoreBonus` only re-rank already legal, nonnegative candidates of a `settled`
  compact member (the defense one after the concern's difficulty-scaled warning delay, for non-scout land units and
  `walls`/`barracks`). They never change caps, posture, legality, yields, queue progress or force creation, and are
  applied after negative scores are rejected, so they cannot revive a cap-excluded unit. During an active preparation
  concern the defense preference replaces the peaceful one.

### Per-posture unit cap (`getMinorCivUnitCap`)
- The militaristic archetype's `+1` while `fortifying` or `mobilizing` is the economy's **one** archetype asymmetry.
- The live cap is checked when a unit is about to be created (production completion and the levy). Each turn,
  `processMinorCivEconomyTurn` dequeues a queue-head unit that would exceed the cap in force this turn (#954); progress
  carries to the next item. There is no disbanding: units that already exist stay when the cap drops.

### Unit domain restriction (#952)
- Minor-civ production is **land-only**: `SAFE_MINOR_CIV_UNIT_TYPES` and `getMinorCivBuildCandidates` filter to land
  domain on top of `UNSAFE_UNIT_TYPES`. Do not reintroduce naval or air candidates until #883 / #884 design them.
  `processCity` / `getTrainableUnitsForCiv` stay domain-agnostic for every other civ.

### Posture evaluation and production-switching policy
- `evaluateMinorCivEconomyPosture` checks, in order: recovery window → `recovering`; formal war or
  `hasImmediateCityThreat` (radius 2) → `mobilizing`; grievance `mobilizing`/`coalition-talks` → `mobilizing`; a
  `forming`/`active` coalition → `mobilizing`; a `wary` grievance at the fortify threshold or no live units →
  `fortifying`; else `settled`. After the last threat, `mobilizing` holds for `MINOR_CIV_THREAT_STAND_DOWN_TURNS`
  (#1692; an old save without `lastImmediateThreatTurn` stands down at once).
- The queue is re-chosen only when it is empty and `queueDecisionInterval` has passed, or the head is no longer a
  legal candidate: no thrashing, and an obsolete item never produces forever. `wantsDefender` biases scoring toward
  defense even while `recovering`.

### Era-band policy
- Every era-gated minor-civ decision reads `resolveNeutralPressureEra`. Never add a second, minor-civ-specific era
  resolver.

### Difficulty policy
- Difficulty tunes **caps, timing and production quantity only** (multiplier, queue interval, unit cap, recovery
  duration, spawn retries). It never changes the candidate catalog, costs, unit quality, spawn legality or what a minor
  civ may observe. A future difficulty knob follows the same split.

### AI-information restrictions
- A minor civ decides from its own city, units and economy/grievance/coalition state, its own `atWarWith`, units within
  the local radius (2 for `hasImmediateCityThreat`, `MINOR_CIV_REGIONAL_GRIEVANCE_RADIUS` for conquest grievance), and
  its own grievances and coalition. Never another civ's roster or strength beyond that radius, a hidden queue, or
  anything behind fog. Difficulty does not change this.

### Regional grievance and coalition thresholds (`MINOR_CIV_COALITION_TUNING`)
- Decay is blocked for `decayBlockedTurnsAfterConquest` turns after a conquest. A coalition forms only in a region
  `isRegionMatureForCoalition` accepts (population or combat units among candidates).

### Expected long-run envelope (from `tests/systems/minor-civ-economy-longrun.test.ts`, #949)
- The long-run test's asserts are the envelope: population within the era ceiling, units within the max cap over all
  postures, spawn retries within budget, at most one posture change per 4 turns on average, rare levies, recovery
  streaks within the largest `recoveryTurns`, and determinism across save/reload. Widen one only in the test, with a
  reason in the PR.

## Minor-Civ Population Ceiling (#948)
- `getMinorCivPopulationCeiling` (keyed by `resolveNeutralPressureEra`) is enforced only in
  `processMinorCivEconomyTurn`; the generic growth system is untouched. It is difficulty-invariant.
- At or over the ceiling, banked food is clamped below `foodNeeded` and the city is fed a zero-surplus yield. Population
  is **never shrunk** (an over-cap legacy save only stops growing). The check runs every turn from live values, so a
  new food source needs no cap-awareness of its own.

## Minor-Civ Era Advancement Grants No Free Content (#948)
- `processMinorCivEraUpgrade` is bookkeeping-only (advances `mc.lastEraUpgrade`). **Never** rewrite `unit.type` or add
  population on era advancement for an economy-enabled minor civ: defenders come from era-gated production, growth
  from the ceiling-bounded economy turn.

## City-State Emergency Levy (#951)
- **Economy owns emergency defender creation.** `performMinorCivEmergencyLevy` (`minor-civ-economy-system.ts`), called
  only from `processMinorCivEconomyTurn`, is the sole path that creates a unit outside paid production. The grievance
  turn is bookkeeping only; `getMinorCivMobilizationBudget` is a read-only signal.
- **One response per turn:** a levy is considered only when no *unit* finished production that turn.
- **Gates, in order** (`evaluateMinorCivEmergencyLevy`): a severe threat → pressure era ≥ 2 → cap not exceeded at the
  `mobilizing` cap → fewer than `MINOR_CIV_LEVY_MIN_DEFENSIVE_FORCE` units in the city → cooldown elapsed → population
  above `MINOR_CIV_LEVY_MIN_POPULATION` → a land melee/ranged/gunpowder candidate from `getMinorCivBuildCandidates`
  (cheapest; never an era→unit table) → a legal spawn tile (`legalSpawnPositions`). A failed spawn costs nothing.
- The population cost is flat (not scaled by the ceiling). The levied unit spawns damaged and, like every minor-civ
  unit, cannot act the turn it appears.
- A levy sets both the recovery window (posture only, ≤ the cooldown) and the cooldown (the hard gate).
- The levy's own land-only check stays even though the candidate source is land-only: defence in depth.
- Every gate, cost and unit choice is difficulty-invariant; only `recoveryTurns` varies.
- Removed as dead and dropped on normalize without a schema bump: the old conscription and trained-defender branches
  and their grievance fields.
