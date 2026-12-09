# Balance tables before they were generated

The constant tables `.claude/rules/balance-*.md` carried until #2005, kept for the reasons in their Why / Rationale
columns. **The values here are a snapshot and may be stale**: the current values are in `docs/balance-knobs.md`,
generated from source. The rules keep every instruction these tables held.

## balance-minor-civ-economy.md: MINOR_CIV_ECONOMY_TUNING

| Challenge | Production multiplier | Queue decision interval (turns) | Recovery turns | Pending-spawn max attempts |
|---|---:|---:|---:|---:|
| Explorer | 0.75 | 5 | 8 | 3 |
| Standard | 1.00 | 4 | 6 | 3 |
| Veteran | 1.15 | 3 | 5 | 4 |

## balance-minor-civ-economy.md: Regional compact preference

| Knob | Value | Scope | Rationale |
|---|---:|---|---|
| `MINOR_CIV_LEAGUE_RULES.peacefulScoreBonus` | +12 | A settled compact member's already legal, nonnegative production candidate | A compact may express its charter through its own queue without changing unit caps, production, yields, legality, or active queue progress. A candidate receives the bonus once when it matches either the charter's yield category or explicit building ID. |
| `MINOR_CIV_LEAGUE_RULES.defenseScoreBonus` | +25 | A settled compact member after its live concern has completed the difficulty-scaled warning delay | Raises only already legal, nonnegative non-scout land units and `walls`/`barracks`; it never changes caps, posture, queue progress, or force creation. |

## balance-minor-civ-economy.md: Per-posture unit cap

| Challenge | settled | fortifying | mobilizing | recovering |
|---|---:|---:|---:|---:|
| Explorer | 1 | 2 | 3 | 1 |
| Standard | 2 | 3 | 4 | 2 |
| Veteran | 2 | 4 | 5 | 2 |

## balance-minor-civ-economy.md: Regional grievance and coalition thresholds

| Constant | Value | Meaning |
|---|---:|---|
| `CONQUEST_PRESSURE` | 35 | Pressure added to every minor civ within the regional radius when a neighboring minor civ is conquered |
| `REPEATED_CONQUEST_PRESSURE` | +15 | Extra pressure if the same conqueror struck another minor civ within `REPEATED_CONQUEST_WINDOW` (12 turns) |
| `WARY_PRESSURE` | 20 | Threshold used by `evaluateMinorCivEconomyPosture` for `wary` pressure to imply `fortifying` |
| `MOBILIZING_PRESSURE` | 45 | Grievance status becomes `mobilizing` at or above this pressure |
| `COALITION_TALKS_PRESSURE` | 70 | Grievance status becomes `coalition-talks`; also the threshold for a minor civ to become a coalition-formation candidate |
| `EMERGENCY_LEVY_PRESSURE_THRESHOLD` | 80 | Feeds `getMinorCivMobilizationBudget.allowsEmergencyLevy` — see Emergency Levy section |
| Pressure decay/turn | 3 (Explorer) / 2 (Standard) / 1 (Veteran) | `pressureDecayPerTurn`, blocked for 4 turns after a conquest event (`decayBlockedUntilTurn`) |
| Coalition-talks countdown | 6 (Explorer) / 4 (Standard) / 3 (Veteran) | `coalitionTalksCountdown` — turns a `forming` coalition waits before declaring war |

## balance-minor-civ-economy.md: Population ceiling

| Pressure era | Population ceiling |
|---|---:|
| 1-2 | 6 |
| 3-5 | 10 |
| 6-8 | 14 |
| 9+ | 18 |

## balance-city-state-graduation.md: MINOR_CIV_GRADUATION_TUNING

| Knob | explorer | standard | veteran | Meaning |
|---|---:|---:|---:|---|
| `minWorldAge` | 4 | 4 | 3 | `resolveWorldAge(state)` must reach this |
| `minAgeTurns` | 150 | 150 | 120 | turns since `MinorCivState.foundedTurn` |
| `populationHeadroom` | 0 | 1 | 2 | population >= `getMinorCivPopulationCeiling - headroom` |
| `minBuildings` | 6 | 5 | 4 | buildings in the city |
| `baseProbability` | 0.03 | 0.04 | 0.06 | chance per cadence turn at score 0 |
| `maxProbability` | 0.06 | 0.08 | 0.12 | chance per cadence turn at score 1 |

## balance-unrest-and-governance.md: Governance policies

| Policy | Pleases | Angers | Pressure row | Amount | Load cost |
|---|---|---|---|---:|---:|
| Conscription Levy | military | commons | Conscription Levy | +3 | 1 |
| Free Trade Charter | merchants | clergy | Free Trade Charter | +2 | 1 |
| Local Autonomy Writ | commons | military | Local Autonomy Writ | −3 | 1 |

## balance-unrest-and-governance.md: Governor knobs

| Knob | Value | Meaning |
|---|---:|---|
| `GOVERNOR_LOAD_COST` | 2 | Governance load one assignment consumes — heavier than a policy's 1, reflecting a bigger one-city administrative commitment. |
| `GOVERNOR_UNREST_RELIEF` | 6 | Flat unrest-pressure relief on the governed city, as its own `'Governor'` row in `getUnrestPressureBreakdown` — independent of the #927 ladder's own rows/formulas. |
| `GOVERNOR_REASSIGNMENT_LOCK_TURNS` | 5 | Anti-thrash lock in either direction (assign or remove), same rationale as `GOVERNANCE_POLICY_LOCK_TURNS`/`FEDERALISM_LOCK_TURNS` — makes placement "a real decision" rather than a free per-turn optimization. |

## balance-logistics.md: Naval endurance

| Knob | Value | Meaning |
|---|---:|---|
| `NAVAL_EXTENDED_AT` / `NAVAL_DEPLETED_AT` | 6 / 12 | Rounds away from support before **extended** / **depleted** |
| `NAVAL_MAX_AWAY_TURNS` | 16 | Cap — recovery after any cruise is a handful of turns |
| `NAVAL_ACTION_COST` | +1 | Extra endurance burned by a round the ship acted (not resting) |
| `NAVAL_PORT_RADIUS` / `NAVAL_HARBOR_RADIUS_BONUS` | 2 / +2 | Own stabilized coastal city support range; a Harbor adds |
| `NAVAL_NEAR_PORT_RECOVERY` | 2 per round | Within range but not in port (no recovery on a round it acted) |
| in port | resets to ready | Standing on the port tile at end of round |
| Extended | −10% combat | `NAVAL_EXTENDED_COMBAT_MULTIPLIER` |
| Depleted | −20% combat, −1 movement (floor 1) | The consequences do not stack beyond these two |

## balance-logistics.md: Air readiness

| Knob | Value | Meaning |
|---|---:|---|
| `AIR_WORN_AT` / `AIR_SPENT_AT` / `AIR_MAX_STRAIN` | 3 / 6 / 8 | Strain thresholds and cap |
| `AIR_MISSION_STRAIN` | strike 2, recon 1, patrol 1, interception 1 | Added by the mission executors via `withAirStrain`; rebase and intercept stance add none and pause recovery |
| `AIR_RECOVERY_PER_ROUND` | 2 | Idle round (no mission/rebase/stance) at a supporting base |
| `AIR_DEGRADED_BASE_RECOVERY` | 1 | Damaged city base (`city.hp` < `AIR_DAMAGED_BASE_HP` = 50) or carrier on **extended** #883 operations |
| depleted #883 carrier | 0 recovery, strikes denied | Read through `getNavalEnduranceStatus`, never a copy of its math |
| Worn / Spent | −10% / −20% combat; Spent cannot strike | Fact key `air-readiness`, owner-visible, in the one combat context (strikes, interception, city-strike damage) |

## balance-city-assault.md: Siege and bombardment constants

| Constant | Value | Why |
|---|---|---|
| `CITY_HP_DEFENSE_FLOOR` | `0.4` | Remaining HP scales assault defense: `0.4 + 0.6 × hp/100`. **Exactly 1.0 at full HP**, so no pre-#974 tuned number moves. A wrecked metropolis is much easier to storm but never free. |
| `CITY_BOMBARDMENT_COEFFICIENT` | `0.4` | Per-shot damage `strength × health% × 0.4`. Per-shot naval damage is unchanged from before #974. |
| `CITY_BOMBARDMENT_MAX_HP_LOSS_PER_TURN` | `20` | Per city, per turn, across **all** attackers and domains. Friendly stacking is uncapped in this codebase, so without it a stack of cheap units floors any city in one turn. 99/20 ⇒ a siege takes ≥5 turns at every era. |
| `CITY_BOMBARDMENT_GARRISON_MITIGATION` | `0.5` | A garrison halves bombardment rather than nullifying it, keeping "station a defender" real counterplay. A garrison is a map unit of the owner on the city tile (`getCityGarrisonUnit`): aircraft based at its airfield and cargo aboard a ship never count, here, for barbarian and pirate sieges, or for capture. |
| `CITY_BOMBARDMENT_REGEN_SUPPRESSION_TURNS` | `1` | A bombarded city does not repair. Regen is otherwise only suppressed within 1 hex, so a unit shelling from range 2 would never out-pace 5 HP/turn. |
