---
paths:
  - "src/systems/minor-civ-*.ts"
  - "src/core/round-phases/minor-civ*"
  - "src/storage/save-manager.ts"
  - "tests/systems/minor-civ-*"
  - "tests/systems/helpers/minor-civ-*"
  - "tests/systems/helpers/pacing-reference-economy.ts"
---

# Balance: Minor-Civ (City-State) Economy

Every city-state economy knob: production, unit caps, posture, population ceiling, era advancement and the emergency levy. Graduation has its own file, `balance-city-state-graduation.md`.

The balance rules are split by subsystem into `.claude/rules/balance-*.md` (#2005).

## Minor-Civ Economy (#950)

Every minor-civ (city-state) economy balance knob lived only in code until now —
`MINOR_CIV_ECONOMY_TUNING` and its siblings in `src/systems/minor-civ-economy-system.ts` and
`src/systems/minor-civ-coalition-system.ts`, predating this file's wonder/national-project/
unrest-relief documentation convention. This section is the umbrella for all of it; the three
sections immediately below it (Population Ceiling #948, Era Advancement #948, Emergency Levy #951)
cover their own topics in full detail and are cross-referenced here rather than duplicated.

**Rule:** any new minor-civ economy knob (a cap, multiplier, interval, cost, cooldown, or
threshold) must add a row to one of the tables in this section or one of the three sections below
it, the same convention as the wonder/national-project/unrest-relief inventories elsewhere in this
file.

### Production multiplier, queue interval, retry limits (`MINOR_CIV_ECONOMY_TUNING`)

| Challenge | Production multiplier | Queue decision interval (turns) | Recovery turns | Pending-spawn max attempts |
|---|---:|---:|---:|---:|
| Explorer | 0.75 | 5 | 8 | 3 |
| Standard | 1.00 | 4 | 6 | 3 |
| Veteran | 1.15 | 3 | 5 | 4 |

`recoveryTurns` is consumed by the Emergency Levy section below. `pendingSpawnMaxAttempts` bounds
`MinorCivEconomyState.pendingUnitSpawn` retries when a completed production unit has no legal
spawn tile the turn it finishes — after the max, the pending spawn is dropped rather than retried
forever (`processMinorCivEconomyTurn`).

### Regional compact peaceful preference (#496)

| Knob | Value | Scope | Rationale |
|---|---:|---|---|
| `MINOR_CIV_LEAGUE_RULES.peacefulScoreBonus` | +12 | A settled compact member's already legal, nonnegative production candidate | A compact may express its charter through its own queue without changing unit caps, production, yields, legality, or active queue progress. A candidate receives the bonus once when it matches either the charter's yield category or explicit building ID. |
| `MINOR_CIV_LEAGUE_RULES.defenseScoreBonus` | +25 | A settled compact member after its live concern has completed the difficulty-scaled warning delay | Raises only already legal, nonnegative non-scout land units and `walls`/`barracks`; it never changes caps, posture, queue progress, or force creation. |

The bonus is absent while the member is not `settled`, has no compact, or the compact is in a
nonquiet readiness state. During an active preparation concern, the +25 defense preference
replaces the peaceful preference. Both are applied only after ordinary candidate scoring has
rejected negative scores, so neither can revive cap-excluded units or otherwise widen the catalog.

### Per-posture unit cap (`getMinorCivUnitCap`)

| Challenge | settled | fortifying | mobilizing | recovering |
|---|---:|---:|---:|---:|
| Explorer | 1 | 2 | 3 | 1 |
| Standard | 2 | 3 | 4 | 2 |
| Veteran | 2 | 4 | 5 | 2 |

**Militaristic archetype bonus:** `+1` to the cap while `fortifying` or `mobilizing` only (no
bonus while `settled` or `recovering`). This is the one deliberate archetype-driven asymmetry in
the whole economy — see "Difficulty policy" below for why nothing else varies by archetype or
difficulty beyond this and the multiplier/interval/timing knobs above.

**Cap-drop mid-production (#954):** the live cap is checked at the moment a unit is about to be
created — both ordinary production completion and the emergency levy — but there is still no
disbanding mechanic: an already-existing unit built while the cap was higher is never retroactively
removed once posture reverts (e.g. `mobilizing` → `settled`) and drops the cap below the current
count. What #954 *does* fix is the queue: `processMinorCivEconomyTurn` checks the live cap against
the live unit count for the queue head's posture immediately before `processCity` runs, every
turn — if a unit already sitting at the queue head (accumulating progress across several turns)
would push the count over the cap that's in effect *this* turn, it is dequeued instead of
completing, mirroring `processCity`'s own "drop an illegal queue head" convention: only the head is
checked (nothing further back is "in production" yet), and any accumulated progress carries into
the next queue item rather than resetting — it resets to 0 only if the resulting queue is empty.
This closes the gap where a unit could keep completing indefinitely once queued, uncapped, purely
because the cap dropped after it was already queued; it intentionally does not touch units that
already exist by the time posture drops.

### Unit domain restriction (#952)

Minor-civ production is **land-only for v1**, catalog-wide: `SAFE_MINOR_CIV_UNIT_TYPES` and
`getMinorCivBuildCandidates` both filter to `(UNIT_DEFINITIONS[unitType]?.domain ?? 'land') ===
'land'`, on top of the existing `UNSAFE_UNIT_TYPES` exclusions (settlers, workers, spies, caravans,
transports). Before this, a coastal minor civ's `getTrainableUnitsForCity` call (itself
coastal-gated) could surface naval units, and `isLegalSpawnTerrain`'s naval branch would place
them — but `planPurposefulMinorCivTurn`'s movement never issues naval/air orders, so a spawned
galley would sit permanently inert, having wasted the production spent on it. `#883` (naval
logistics) and `#884` (air logistics) own any future minor-civ design in this space; until one of
those ships, do not reintroduce naval/air candidates here. This does not retroactively remove an
already-existing naval unit from a save that predates this restriction — only future production is
affected — and it does not touch `processCity`/`getTrainableUnitsForCiv`, which stay domain-agnostic
for every other civ.

### Posture evaluation and production-switching policy

`evaluateMinorCivEconomyPosture` resolves one of `settled` / `fortifying` / `mobilizing` /
`recovering` from (checked in this order): an active `localRecoveryUntilTurn` window → `recovering`;
formal war (`atWarWith.length > 0`) or `hasImmediateCityThreat` (any non-owned, non-transported
unit within hex distance **2** of the city) → `mobilizing`; a regional grievance at `mobilizing` or
`coalition-talks` status → `mobilizing`; membership in a `forming` or `active`
`minorCivCoalitions` entry → `mobilizing`; a `wary` grievance at pressure ≥ 20, or zero live units
→ `fortifying`; otherwise → `settled`.

**Stand-down delay (#1692):** after the last turn a hostile unit stood inside the alarm radius
(`MinorCivEconomyState.lastImmediateThreatTurn`, written by `processMinorCivEconomyTurn`), the
city-state stays `mobilizing` for `MINOR_CIV_THREAT_STAND_DOWN_TURNS` (3) more turns. A camp's
raiders arrive every few turns; standing down between raids dropped the unit cap and dequeued the
defender in production (#954). Difficulty-invariant; the field is optional and a save without it
stands down immediately, as before (no migration).

The production queue is **not** re-evaluated every turn — `chooseMinorCivQueueItem` only runs
when the queue is empty and at least `queueDecisionInterval` turns have passed since the last
decision, **or** the current queue head is no longer a legal candidate (tech/era/resource
obsoleted it since it was queued). This is deliberate: it prevents the queue from thrashing every
turn as posture flickers, while still guaranteeing an obsolete queued item never produces forever.
`getMinorCivMobilizationBudget.wantsDefender` (grievance `mobilizing`/`coalition-talks` status)
biases `chooseMinorCivQueueItem`'s scoring toward defense even when the base posture is
`recovering` — recovery affects the *default* (no-active-grievance) production weighting only, it
never means "ignore an ongoing invasion" (see Emergency Levy section).

### Era-band policy

Every era-gated minor-civ decision (tech/resource/building eligibility, the population ceiling,
the emergency levy's region-immaturity embargo) reads `resolveNeutralPressureEra` — the single
canonical era/maturity source, keyed off nearby major-civ tech state. There is no second,
minor-civ-specific era resolver anywhere in this system; if a new minor-civ mechanic needs to know
"how mature is this region," it must call this same function rather than reintroduce one.

### Difficulty policy

Explorer/Standard/Veteran tune **caps, timing, and production quantity only** — the production
multiplier, queue decision interval, per-posture unit cap, recovery duration, and pending-spawn
retry budget above. They never change: which units/buildings are in the candidate catalog, what
anything costs (population, production), unit quality (HP, readiness), spawn legality rules, or
what a minor civ is allowed to observe. The Emergency Levy section's own "Difficulty parity" note
is the concrete instance of this rule already enforced in tests; this is the general policy that
any *future* difficulty-varying knob must follow the same split.

### AI-information restrictions

A minor civ's economy and mobilization decisions may only read information a locally-aware actor
would plausibly have:

- its own city, units, and economy/grievance/coalition state;
- its own formal war state (`diplomacy.atWarWith`);
- other units within a small local radius of its own city — hex distance **2** for
  `hasImmediateCityThreat` (posture/levy "is there an immediate threat" check), hex distance
  **14** for `MINOR_CIV_REGIONAL_GRIEVANCE_RADIUS` (how far a minor-civ conquest elsewhere raises
  this civ's grievance pressure against the conqueror);
- pressure/status of its own tracked grievances and any coalition it belongs to.

It may **not** read: another civ's full unit roster or military strength anywhere off that local
radius, another civ's hidden production queue, or anything behind normal fog-of-war/discovery
rules that a player wouldn't otherwise see. Difficulty does not widen or narrow this — see
"Difficulty policy" above.

### Regional grievance and coalition thresholds (`minor-civ-coalition-system.ts`)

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

A region needs population ≥ 6 total or ≥ 2 living combat units among candidate coalition members
(`isRegionMatureForCoalition`) before a coalition can form at all — this is why a coalition
member's own long-run trace (see envelope below) reliably resolves out of `forming` well inside
90 turns rather than stalling indefinitely.

### Expected long-run envelope (from `tests/systems/minor-civ-economy-longrun.test.ts`, #949)

These are the actual bounds the long-run test suite enforces, not aspirational targets — a future
change that needs to widen any of them must update both the test and this table in the same PR:

| Signal | Bound | Source |
|---|---|---|
| Population | Never exceeds the era-banded ceiling (see #948 section below); never negative | `assertNoRunaway`, per-turn `populationCeiling` (the separate, narrower `#951`-scoped test in `minor-civ-economy-system.test.ts` additionally checks population never drops below the emergency-levy floor over a 120-turn war) |
| Live unit count | Never exceeds the **max cap across all four postures** (not just the current posture's cap — see "Cap-drop mid-production (#954)" above: #954 stops a queued unit from completing over the current cap, but never disbands an already-existing unit built during an earlier higher-cap posture) | `assertNoRunaway`, per-turn `unitCap` |
| Pending-spawn attempts | Never exceeds `pendingSpawnMaxAttempts` for the active challenge tier | `assertNoRunaway` |
| Posture changes | At most 1 per 4 turns on average over the run (`ceil(turns / 4)`) — catches thrashing, not legitimate scenario arcs | `assertNoRunaway`, `postureChangeCount` |
| Emergency levies | Rare: > 0 but ≤ 1 per 10 turns over a 120-turn sustained-war simulation | flagship "100+ turn conflict" test |
| Recovery duration | Longest unbroken streak of `recovering=true` samples never exceeds `MAX_RECOVERY_TURNS` (8, the Explorer-tier `recoveryTurns` — the largest across all three tiers) | flagship "100+ turn conflict" test, `longestConsecutiveRun` |
| Determinism | Same seed + starting state → byte-identical multi-turn trace; save → reload → process-one-turn matches the uninterrupted path | `#949 — determinism` tests |

## Minor-Civ Population Ceiling (#948)

A one-city minor civ (city-state) has no housing/population cap in the generic
`processCity` growth system (that system grows any civ's city by at most +1
population/turn whenever accumulated food crosses `foodNeeded`, with no upper
bound). Left alone across a long peaceful game, a city-state can become an
implausible megacity. `getMinorCivPopulationCeiling` in
`src/systems/minor-civ-economy-system.ts` bounds this, enforced only inside
`processMinorCivEconomyTurn` — the generic city-growth system used by every
other civ is untouched.

**Ceiling table** (`MINOR_CIV_POPULATION_CEILING_BY_ERA_BAND`), keyed off
`resolveNeutralPressureEra` — the same canonical era/maturity source already
used for minor-civ production eligibility, not a second era resolver:

| Pressure era | Population ceiling |
|---|---:|
| 1-2 | 6 |
| 3-5 | 10 |
| 6-8 | 14 |
| 9+ | 18 |

Every band stays at or below the reference-economy single-city max-development
proxy (population 12, `tests/systems/helpers/pacing-reference-economy.ts`) or
close to it, and well below what an unbounded multi-city major civ can reach.
**Difficulty-invariant**: `MINOR_CIV_ECONOMY_TUNING` varies production
multiplier and unit caps by challenge tier, but food yield has no existing
difficulty tuning, so the ceiling does not vary by challenge either.

**At-cap food behavior:** while `city.population >= ceiling`,
`processMinorCivEconomyTurn` (1) clamps any already-banked `city.food` below
`foodNeeded` (so a legacy over-cap save's stale banked food can never
re-trigger growth the instant it's next processed) and (2) feeds `processCity`
a synthetic food yield equal to `population` (zero net surplus), so `food`
stays flat instead of banking toward a multi-level jump. This never happens to
a city below the ceiling — normal growth is untouched there.

**Over-cap legacy saves:** population is never shrunk on load or on the first
post-patch turn. The cap only blocks *further* growth
(`population >= ceiling` suppresses growth for `population` strictly greater
than `ceiling` exactly the same way it does for `population === ceiling`).
Once the era-scaled ceiling rises above an already-over-cap population,
growth resumes normally.

**Rule:** any future minor-civ economy change that can increase food yield
(a new building, a new archetype bonus, a new resource effect) does not need
its own cap-awareness — the suppression is computed fresh every turn from the
live `population` vs. live `getMinorCivPopulationCeiling` result, not from a
one-time check.

## Minor-Civ Era Advancement Grants No Free Content (#948)

`processMinorCivEraUpgrade` in `src/systems/minor-civ-system.ts` no longer
rewrites existing unit types or grants free population when local pressure
era advances (it did both, unconditionally, prior to #948 — the H2 finding
from the #490 audit). It is bookkeeping-only: it advances
`mc.lastEraUpgrade` to the new pressure era and does nothing else.
Era-appropriate defenders come exclusively from production
(`getMinorCivBuildCandidates` / `chooseMinorCivQueueItem`, both already
era-gated via `getMinorCivCompletedTechBand`); population growth comes
exclusively from the ceiling-bounded economy turn above. **Never** reintroduce
`unit.type = <newer type>` or `city.population += N` keyed off world/pressure
era advancement for an economy-enabled minor civ — that is exactly the "magic
spawn" pattern this rule exists to prevent. No `!mc.economy` legacy backstop
is retained: `economy` is normalized for every minor civ on every turn
(`processMinorCivEconomyTurn`) and on every save load (`save-manager.ts`), and
`lastEraUpgrade` starts at the placement-time pressure era, so the upgrade
condition cannot fire before an economy-normalizing pass has already run.

## City-State Emergency Levy (#951)

`#490`'s original design intended one shared mobilization budget deciding what a city-state does
under pressure. What actually shipped diverged into three overlapping mechanisms: ordinary
production bias (`getMinorCivMobilizationBudget.wantsDefender`, live), a grievance-layer
"conscription" defender spawn (live but reachable), and a grievance-layer "trained defender"
mobilization-progress spawn (its own accumulation, never actually reachable because the only real
caller passed `allowDefenderSpawns: false`). `#951` consolidated these into one owner:

- **Economy owns all emergency defender creation.** `performMinorCivEmergencyLevy` in
  `src/systems/minor-civ-economy-system.ts`, called only from `processMinorCivEconomyTurn`, is the
  sole mutation path that can materialize a unit outside ordinary paid production.
  `processMinorCivRegionalGrievanceTurn` (`minor-civ-coalition-system.ts`) is bookkeeping-only —
  pressure decay and status resolution, never a spawn.
- **Grievance/coalition owns the "why."** `getMinorCivMobilizationBudget` stays a deterministic,
  read-only signal (`wantsDefender`, `allowsEmergencyLevy`); it does not mutate state and is not
  itself where a levy decision is made.
- **One budget, one response per turn.** Ordinary paid production is tried first
  (`processCity`/`chooseMinorCivQueueItem`, already biased toward defense by `wantsDefender`). An
  emergency levy is only evaluated when no *unit* completed production that same turn — a
  completed building does not suppress it, since it doesn't address a military emergency.
- **Emergency levy gates** (`evaluateMinorCivEmergencyLevy`, all required, in this order): a severe
  threat exists (`allowsEmergencyLevy`, or `hasImmediateCityThreat`'s local-radius war/barbarian
  scan) → local pressure era >= 2 (the exact era>=2 embargo the pre-#951 conscription branch had —
  a brand-new era-1 city-state cannot levy no matter how severe the threat looks, so a young player
  cannot trigger an emergency army in the first few turns) → live cap not exceeded (`currentUnits + 1 <= getMinorCivUnitCap(..., 'mobilizing')`) →
  city not already fielding `MINOR_CIV_LEVY_MIN_DEFENSIVE_FORCE` (2) or more living units → levy
  cooldown elapsed (`levyCooldownUntilTurn`, `MINOR_CIV_LEVY_COOLDOWN_TURNS` = 10 turns,
  difficulty-invariant) → population above `MINOR_CIV_LEVY_MIN_POPULATION` (2, i.e. population
  must be > 2) → a land-domain defensive-class candidate exists in the same tech/era/resource-gated
  catalog ordinary production already draws from (`getMinorCivBuildCandidates`, filtered to
  `melee`/`ranged`/`gunpowder` classes, cheapest wins — no hardcoded era→unit table) → a legal spawn
  tile exists (`legalSpawnPositions`, the same helper production completion uses). A failed spawn
  charges no population and sets no cooldown/recovery.
- **Population cost:** flat `MINOR_CIV_LEVY_POPULATION_COST` (1), charged only on a successful
  spawn. Not scaled by the `#948` population ceiling — the ceiling describes safe maximums, not
  spendable credit, so a high-cap late-game city gets no cheaper levy than an early one.
- **Levy unit quality:** `MINOR_CIV_LEVY_UNIT_HEALTH` = 65 (65% of the 100 max HP every unit spawns
  at). Every minor-civ-created unit (ordinary production included) already spawns with
  `hasActed`/`hasMoved` set and zero movement left, so a levied unit categorically cannot act,
  move, or attack the turn it appears — no separate readiness system was needed.
- **Recovery vs. cooldown are two different durations, not duplicate state.** A successful levy
  sets both `localRecoveryUntilTurn` (`MINOR_CIV_ECONOMY_TUNING[challenge].recoveryTurns`: 8/6/5 by
  difficulty — an already-difficulty-tuned knob this PR finally wires up) and `levyCooldownUntilTurn`
  (`turn + 10`, flat). Recovery is a **posture-only** signal (`evaluateMinorCivEconomyPosture`
  returns `'recovering'`, biasing production toward `food`) and does not by itself block another
  levy attempt; the cooldown is the actual hard gate. Because `recoveryTurns` (max 8) is always
  <= the cooldown (10), an active recovery window always implies the cooldown is also still active
  — the two never contradict each other, and recovery ending early does not reopen the levy.
  `wantsDefender`-driven queue biasing (`chooseMinorCivQueueItem`) already overrides a `'recovering'`
  posture back toward defense scoring when a real grievance is still active, so recovery does not
  mean "ignore an ongoing invasion" — it only affects the default (no-active-grievance) production
  weighting.
- **Land-defense only, always.** The levy candidate filter excludes naval/air/siege/mounted/armor
  regardless of the host city being coastal. See "Unit domain restriction (#952)" above — that
  restriction now also excludes naval/air from `getMinorCivBuildCandidates` catalog-wide, so the
  levy's own domain check is redundant with its upstream candidate source, but is kept anyway as
  an explicit, cheap, defense-in-depth guarantee of the levy's own "always land" contract — do not
  remove it on the assumption the upstream filter alone is sufficient.
- **Difficulty parity.** Every gate above (legality, population cost, unit choice, HP, spawn rules,
  visibility) is identical across Explorer/Standard/Veteran. The only difficulty-varying input is
  `recoveryTurns` — a posture-only signal, not a legality or cost difference — and it was already
  difficulty-tuned in `MINOR_CIV_ECONOMY_TUNING` before `#951`.
- **Removed as dead:** the grievance-layer `ERA_DEFENDER_UNIT` era→unit table, its "conscription"
  and "trained defender" spawn branches, `MinorCivRegionalGrievance.mobilizationProgress`,
  `.lastMobilizedTurn`, `.conscriptCooldownUntilTurn`, and `.recoveryStrainedUntilTurn`. Old saves
  carrying any of these are tolerated (fields silently dropped on normalize) with no schema bump.
