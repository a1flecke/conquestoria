---
paths:
  - "src/systems/**"
  - "src/ai/**"
  - "src/core/**"
  - "src/storage/save-manager.ts"
  - "src/ui/governance-panel.ts"
  - "src/ui/selected-unit-info*.ts"
  - "src/ui/campaign-setup.ts"
  - "src/ui/hotseat-setup.ts"
  - "src/ui/notification-routes/world-routes.ts"
  - "scripts/report-research-pacing.ts"
  - "tests/systems/**"
  - "tests/ai/**"
  - "tests/core/**"
  - "tests/simulation/**"
  - "tests/storage/minor-civ-graduation-save.test.ts"
  - "tests/fixtures/research-pacing-characterization.json"
  - "docs/tech-strategic-choice-audit.md"
---

# Game Balance Rules

Living reference for yield ceilings, movement stacking policy, and national project invariants. Tests in `tests/systems/national-project-balance.test.ts` and `tests/systems/wonder-definitions.test.ts` enforce these mechanically.

## Wonder Reward Ceilings

- `civYieldBonus` (empire-wide): any single yield key ≤ +6. No single key may exceed +6 at any era.
- `cityYieldBonus` (host city only): any single yield key ≤ +4.
- At most **2 keys** per yield bonus object.
- **No per-city or per-route scaling** (e.g., "+2 gold per coastal city" or "+1 gold per trade route") unless the wonder is in the allowlist below with a documented justification.

**Per-city/per-route wonder allowlist:** *(empty — add entries here with justification if a future wonder requires scaling)*

## National Project Reward Ceilings

National projects have stricter rules than wonders because every civ can build them (not first-come-first-served globally).

- Prefer a **single yield type** in `civYieldBonus`.
- If two yield types are used, **neither key may exceed +3**.
- `civYieldBonus` total (sum of all keys) must not exceed the era-scaled ceiling:
  - Era 1–2: ≤ 2
  - Era 3–4: ≤ 5
  - Era 5–6: ≤ 7
  - Era 7+: ≤ 9
- **No `cityYieldBonus`** on national projects — effects must be empire-wide.
- **No per-city or per-route scaling** unless in the allowlist below.
- National projects must have `uniquePerEmpire: true`.
- `nationalProject.homeEra` must be in range 1–12.

**Per-city/per-route national project allowlist:**
- `grand_bazaar` (era 2): "+1 gold per city" — justified because empire size is naturally ≤ 4 cities at era 2, capping actual gain at +4 gold.
- `colonial_administration` (era 6): "+2 gold per city beyond your 4th" — thematically rewards colonial expansion; self-limiting because additional cities require production investment; maximum ~+12 gold (10 cities × 2) but duration limited to 3 eras with fade.

## Movement Bonus Stacking Policy

Movement bonuses are the most easily broken stat — small integers stack to produce scout-speed armies. Before adding any movement bonus (to a tech, building, wonder, or national project):

1. List every currently active source of movement bonus for the same unit class.
2. Confirm the total stacked bonus for any unit in any single era does not exceed +2 movement from empire-wide sources.
3. Document the stacking analysis in a comment on the definition.

**Current movement bonus inventory** (update this table when adding new bonuses):

| Source | Type | Applies to | Bonus | Era active |
|---|---|---|---|---|
| `trade-winds` tech | tech | naval units | +1 move | era 6+ |
| Navigator's Compass wonder | wonder (special) | naval units | +1 move | era 5+ (permanent) |
| Road Corps national project | national project | — | (road construction speed, no movement) | era 3–5 |
| National Railway national project | national project | — | (trade route gold, no movement) | era 7–9 |
| `military-logistics` tech | tech | all land units | road entry cost 1 → 0.5 (not additive +N) | era 4+ |
| `railway-expansion` tech | tech | all land units | road entry cost 1 → 0.5 (not additive +N; does not stack with Military Logistics) | era 7+ |
| `gps-navigation` tech | tech | land units in own territory | ignores hills/forest extra cost (terrain cost 1) | era 12+ |
| Mongolia `mounted_movement` civ bonus (also the custom Expansionist trait) | civ bonus | mounted land units of that civ only | +1 move, baked in at unit creation | whole game |
| Seize the Moment grant (#1807) | heroic command | one acted unit per selected grant target | `SEIZE_GRANT_MOVEMENT_POINTS` (1) same-turn point, gated by the per-turn `seizeGrantedBy` marker; never added to a normal allowance (eligible units always have 0) | whole game |

**Seize grant stacking analysis (#1807):** the grant is a same-turn action budget on a unit that has *acted* (whose movement is therefore 0 by every executor's convention and by `getUnitMovementBudget`), so it never adds to a normal allowance and cannot stack with the rows above — the same unit's next-turn movement comes from `resetUnitTurn` as always. Interactions, each deliberate and pinned: road discounts apply to the granted point exactly as to any movement (with `military-logistics` it buys two 0.5 road steps — `movement-resolver.test.ts` "two half-cost road steps"); Mongolia's bonus is baked in at unit creation and never re-applied by the grant; #883's depleted −1 applies in `resetUnitTurn` and never to the grant; and the forced-march rule (a ≥1-budget unit may enter an adjacent cost-2 tile) is derived from the same movement primitives in both the spendability probe and the executor, so the two can never disagree.

**Mongolia stacking analysis (#1692):** the only other land-unit movement sources are road discounts and `gps-navigation`, which change tile *cost*, not movement points, so a Mongol mounted unit's additive total is +1 (limit +2). It is one civilization's identity, not an empire-wide source every civ can reach.

**Roads discount, they don't stack:** entering a `hasRoad` tile always costs 1 movement, or 0.5 if the moving unit's owner has `military-logistics` **or** `railway-expansion` — never both at once (0.5 is the floor, not 0.25). See `tests/systems/road-system.test.ts` for the explicit no-stack regression.

**Why Road Corps and National Railway don't grant movement:** early drafts gave both +1 road movement, which stacked to +2 on roads for an era 3–8 overlap window. Both were revised to non-movement effects to respect this policy.

## City Attack & Capture (#974)

Three actions exist against a hostile city, all resolved by `resolveCityInteraction`
(`src/systems/city-interaction.ts`) — the single source of truth consumed by highlights,
the tap preview, the executor and the AI. Anything it offers must be executable; anything
it withholds must come back in `denied` with player-facing copy. Never add a fourth city
action anywhere but here.

| Action | Eligibility | Effect |
|---|---|---|
| Attack the defender | any unit that can attack units at that distance; city garrisoned | ordinary unit combat |
| Bombard | `attackProfile.kind` of `ranged`/`bombard`, `targets ∋ 'city'`, distance `1…profile.range` | −HP, floors at 1, never captures or razes |
| Capture | `domain === 'land'`, `strength > 0`, `targets ∋ 'city'`, distance **1**, city ungarrisoned, major-civ owner | decisive assault |

**Capture is adjacent-only for every unit.** `beginMajorCityAssault` rejects distance ≠ 1;
gating a preview on `profile.range` instead produces an offer the executor refuses.

**Constants** (`city-siege-system.ts` / `city-bombardment-system.ts`):

| Constant | Value | Why |
|---|---|---|
| `CITY_HP_DEFENSE_FLOOR` | `0.4` | Remaining HP scales assault defense: `0.4 + 0.6 × hp/100`. **Exactly 1.0 at full HP**, so no pre-#974 tuned number moves. A wrecked metropolis is much easier to storm but never free. |
| `CITY_BOMBARDMENT_COEFFICIENT` | `0.4` | Per-shot damage `strength × health% × 0.4`. Per-shot naval damage is unchanged from before #974. |
| `CITY_BOMBARDMENT_MAX_HP_LOSS_PER_TURN` | `20` | Per city, per turn, across **all** attackers and domains. Friendly stacking is uncapped in this codebase, so without it a stack of cheap units floors any city in one turn. 99/20 ⇒ a siege takes ≥5 turns at every era. |
| `CITY_BOMBARDMENT_GARRISON_MITIGATION` | `0.5` | A garrison halves bombardment rather than nullifying it, keeping "station a defender" real counterplay. A garrison is a map unit of the owner on the city tile (`getCityGarrisonUnit`): aircraft based at its airfield and cargo aboard a ship never count, here, for barbarian and pirate sieges, or for capture. |
| `CITY_BOMBARDMENT_REGEN_SUPPRESSION_TURNS` | `1` | A bombarded city does not repair. Regen is otherwise only suppressed within 1 hex, so a unit shelling from range 2 would never out-pace 5 HP/turn. |

**Ambient siege vs an aimed shot.** A unit deliberately spending its action bombards
*through* a garrison (`ignoreGarrison: true`). Barbarian and pirate ambient siege ticks keep
the hard block, so stationing a defender remains counterplay against them. Any new caller of
`resolveCitySiegeDamage` must choose deliberately; the default is the hard block.

**Counter-fire is adjacency-only.** A walled city answers a bombardier at distance 1
regardless of garrison; range 2–3 is safe. That asymmetry is what pays for a slower,
longer-ranged siege unit.

**Invariants.** Bombardment awards no experience and no quest/wonder progress (ranged units
must not farm veterancy on a city). It is difficulty-invariant — `preventDestruction` bypasses
`citySiegeDestructionEra`, the only city-siege challenge knob. It never captures, razes, or
destroys. A shot that would deal 0 is denied with its cause, never a burned turn.

**AI.** Bombardment is scored by the assault-odds delta it buys the best capture-capable
friendly unit within `AI_BOMBARDMENT_FOLLOWUP_RADIUS` (3) hexes, plus a damage-proportional
baseline so a fleet with no landing force still wears a coastal city down — matching
`rankCapture`'s convention of never fully excluding an action. There is no domain check and
no AI-only city exception; the AI uses the same `resolveCityInteraction` legality the player
does.

**Rule:** any new city action, constant, or bombardment caller must add a row above and be
reachable through `resolveCityInteraction`.

## Happiness Inventory

Happiness reduces unrest pressure at 2 pressure per point
(`computeUnrestPressure` / `getUnrestPressureBreakdown` in
`faction-pressure.ts`). Unlike yields, happiness has no MR12-style ceiling rule
of its own yet — this table exists so future additions stay legible and
proportionate to what's already here.

| Source | Scope | Amount | Era active |
|---|---|---|---|
| Temple building | city | +1 | era 3+ (`philosophy`) |
| Amphitheater building | city | +1 | era 4+ (`drama-poetry`) |
| Monastery building | city | +1 | era 5+ (`monastic-orders`) |
| Concert Hall building | city | +1 | era 6+ (`baroque-music`) |
| Luxury resources (each type owned) | empire | +1 each | varies by resource |
| Beast-slayer's feast (Hunt crisis reward) | empire | +2 | temporary, 5 turns |
| Religious serenity (Serenity boon) | city (own-faith followers only) | +1 | era 3+ (Sacred Council + serenity boon chosen) |

**Rule:** any new happiness source (building, wonder, tech, resource) must add
a row here and stay at +1 per single source unless a documented gameplay
reason requires more (matching the spirit of the wonder/national-project yield
ceilings above, applied to happiness).

## Unrest Relief Inventory

Distance-from-capital and empire-overextension unrest pressure
(`getUnrestPressureBreakdown` in `faction-pressure.ts`) are deliberate,
permanent pressures — a wide empire is *meant* to feel scale. Every era where
they bite gets a **bought, deliberate** counter: the administration ladder
(#919). Each counter emits its own negative breakdown row via an entry in
`UNREST_RELIEF_SOURCES`; it never edits the positive-row formulas in place.

| Source | Building id | Rows it relieves | Formula (per city) | Era active |
|---|---|---|---|---|
| Courthouse | `courthouse` | Distance from capital, Empire overextension | `relief = min( round(0.5·distRow) + min(3, overextRow),  max(0, (distRow + overextRow) − 2) )` | era 2+ (`magistracy`) |
| Military Administration | `military-administration` | War weariness, Recent conquest | `relief = min(8, max(0, warRow − 4)) + min(10, max(0, conquestRow − 8))`; combined relief is at most `18` | era 3+ (`civil-service`) |
| Road & Post Network | — | Distance from capital | For an owned-road connection to the capital: `min(round(0.35·D), 6, max(0, D−4), max(0, D+O−2−courthouseRelief))` | era 4+ (`military-logistics`) |
| Regional Capital | `regional_capital` | Distance from capital | For one completed owner-held non-capital seat: `min(D−nearestSeatPressure, 10, max(0, D+O−2−courthouseRelief−roadPostRelief))` | era 4+ (`political-philosophy`) |
| Bureaucracy | — | Empire overextension | Recompute overextension with `OVEREXTENSION_FREE_CITIES + 3`: `raw = O − hypotheticalO`; `relief = min(raw, 9, max(0, D+O−2−courthouseRelief−roadPostRelief−regionalCapitalRelief))` | era 5–6+ (`separation-of-powers`) |
| Railway Administration | — | Distance from capital | Requires Road & Post Network already active (`military-logistics` + owned-road connection) plus `railway-expansion`: `relief = min(round(0.2·D), 4, max(0, D+O−2−courthouseRelief−roadPostRelief−regionalCapitalRelief−bureaucracyRelief))` | era 7+ (`railway-expansion`) |
| Federal Autonomy | — | Empire overextension | Persistent civ toggle (not automatic): `raw = max(0, O − bureaucracyRelief)`; `relief = min(raw, max(0, D+O−2−courthouseRelief−roadPostRelief−regionalCapitalRelief−bureaucracyRelief−railwayRelief))`. Costs 20% of positive gold income per turn while enabled (`FEDERALISM_REMITTANCE_LOSS_FRACTION`); toggling either direction locks further toggles for `FEDERALISM_LOCK_TURNS` (8) turns. | era 10+ (`decolonization`) |

**Rule:** any new distance / overextension / unrest-relief source — a future
ladder rung (roads-cut-distance, second seat of government, civil-service
bureaucracy, federalism, governors) or anything else — MUST:

1. add a row to this table, and
2. register an `UnrestReliefSource` entry in `UNREST_RELIEF_SOURCES`
   (`src/systems/faction-relief.ts`), keyed to `buildingId` or
   `researchUnlockTechId` so AI production/research score it generically.

It must keep a **residual floor** (the `COURTHOUSE_SPRAWL_FLOOR` pattern —
scale always costs something) and must **never relieve more sprawl than the
city actually has**. The AI production valuation
(`unrestReliefScore` in `src/ai/ai-production.ts`) and the AI research pull
(`unrestReliefTechBonus` in `src/ai/ai-research.ts`) both key off this table,
so a new entry is valued automatically.

Road & Post Network accepts only continuous completed road tiles currently
owned by the city owner (plus own city centers); foreign, allied, neutral, and
water gaps never count. It is difficulty-invariant, owner-scoped for hot seat,
derived from existing roads/techs without a save migration, and emits its own
negative row rather than altering the base distance formula. `D` is the
positive distance row and `O` the positive overextension row; the final terms
keep at least 4 distance pressure from roads alone and at least 2 total sprawl
pressure when stacked with a Courthouse.

Regional Capital uses the same direct axial distance as the base row, not roads or
pathfinding. It is one permanent milestone national project per empire and cannot
be placed in the true capital. Courthouse, Road & Post, then Regional Capital are
evaluated in that order, preserving at least two total sprawl pressure. Capturing
or razing its host removes the former owner's project record and building; a captor
does not inherit it and the former owner can rebuild if normally eligible. The
formula is owner-scoped, difficulty-invariant, and has no save migration.

## Unrest Instant-Action Costs (Appease vs Concede)

Two gold-only instant actions clear/suppress a city's unrest
(`src/systems/faction-commands.ts`). They must stay a **real choice** — neither
strictly dominates:

| Action | Cost | Immediate effect | Persistent effect | Repeat limit |
|---|---|---|---|---|
| Appease (`appeaseFaction`) | `getCityAppeaseCost` = `population × 15` | partial: `-2` unrest turns, revolt→unrest, clears spy pressure — does **not** clear unrest | none | once per city per turn |
| Concede (`concedeToMovement`) | `getConcessionCost` = `population × 15 × CONCESSION_COST_MULTIPLIER` (2), or `× CONCESSION_COST_MULTIPLIER_CIVICS` (1.5) with a current-era civics-track tech | full clear | `CONCESSION_IMMUNITY_TURNS` (15) of no new unrest, incl. contagion spread | none |

**Invariant (#918):** `getConcessionCost(state, city) > getCityAppeaseCost(city)`
for every city size, discounted or not. `CONCESSION_COST_MULTIPLIER_CIVICS` MUST
stay `> 1` — collapsing the civics discount to `1` (exact parity with Appease)
makes Concede strictly dominate and removes the decision. Enforced by
`tests/systems/faction-system.test.ts` → "never costs the same as or less than
Appease for any city size, discounted or not (#918)".

**Difficulty / AI:** both costs and both effects are identical across Explorer /
Standard / Veteran — no challenge-profile input to either cost helper (the
challenge profile scales unrest *pressure* only, not action cost). The AI uses
`appeaseFaction` via the shared helper and does not concede; that is intentional
(a bot cannot value the 15-turn immunity payoff) and stays rational as long as
the invariant above holds.

## Governance Policy Inventory (#987)

A separate table from the Unrest Relief Inventory above — governance policies
are a player *choice* with a real tradeoff, not an infrastructure investment
that only relieves pressure. Each policy is a flat, deterministic, attributable
unrest-pressure row (`src/systems/governance-policy-definitions.ts`,
consumed generically by `getUnrestPressureBreakdown` in `faction-pressure.ts`)
plus a governance-load cost (`src/systems/governance-capacity.ts`). None of
these touch the #927 relief ladder's own rows or `UNREST_RELIEF_SOURCES` table.

| Policy | Pleases | Angers | Pressure row | Amount | Load cost |
|---|---|---|---|---:|---:|
| Conscription Levy | military | commons | Conscription Levy | +3 | 1 |
| Free Trade Charter | merchants | clergy | Free Trade Charter | +2 | 1 |
| Local Autonomy Writ | commons | military | Local Autonomy Writ | −3 | 1 |

**Administrative capacity** (`getGovernanceCapacity`) is structural only — 3
base, +1 each (max +4) for an owned Courthouse, an owned Regional Capital,
`separation-of-powers`, and `railway-expansion`, plus a posture bonus:
`+floor(cityCount / 3)` (max +4) under `centralized` posture, +0 under
`autonomous`. **Load** (`getGovernanceLoad`) is purely distance-from-capital
sprawl — `floor(distanceFromCapital / 5)` per city, halved (floored) under
`autonomous` posture (the tall-vs-wide difference: autonomy dampens
distant-city load, centralized does not) — plus the sum of active policies'
load costs. Deliberately not a flat per-city charge: capacity's own per-city
bonus is capped, so an unbounded per-city load term would make governance
capacity permanently unusable for the largest, most sprawling empires — a
city close to the capital costs zero load. A policy can only be
enabled if doing so would not push load over capacity —
`setGovernancePolicy` in `governance-policy-system.ts` is the only mutation
path and enforces this, plus a per-policy `GOVERNANCE_POLICY_LOCK_TURNS` (5)
toggle lock in either direction (same anti-thrash rationale as
`FEDERALISM_LOCK_TURNS`).

**Posture** (`getGovernancePosture`) is not a new field: `'autonomous'` is
exactly `civ.federalismEnabled === true` (Federal Autonomy, rung 6 of the
relief ladder above) and `'centralized'` is its absence — the posture getter
is a thin reframing of the existing toggle, not a parallel mechanism. Toggling
posture still goes through `setFederalismStance`/`canToggleFederalism`
unchanged.

**Rule:** any new governance policy must add a row above, and must not
introduce a policy-id branch anywhere in `faction-pressure.ts`, `faction-relief.ts`,
`governance-capacity.ts`, `basic-ai.ts`, or `governance-panel.ts` — all four
are generic over `GOVERNANCE_POLICY_DEFINITIONS`.

## Passage vs Support Inventory (#871 / #870)

Three answers, three homes, never one boolean: **sovereignty** is `tile.owner` (city-territory);
**passage** ("may this armed land unit be there?") is `territorial-access.ts`
(`classifyTerritorialRelation`, see `.claude/rules/movement-actions.md`); **support** ("what does
the host owe it there?") is decided per capability, below. Both later answers read the *same*
`TerritorialRelation`, so they cannot disagree about who the owner is or what treaty exists.

| Relationship (mover ↔ tile owner) | Move through | Land supply (attrition) | Heal / reinforce | Air base | Naval port support | Trade route |
|---|---|---|---|---|---|---|
| own | ✔ | source of supply (own cities/forts) | ✔ (own tile / city) | ✔ (own city/carrier) | own | abstract |
| alliance | ✔ | *no supply*, **no attrition** (`allied`) | ✘ (own tiles only) | ✘ (same-owner only) | ✘ (#883: own ports only) | abstract |
| vassal ↔ overlord | ✔ | *no supply*, **no attrition** (`allied`) | ✘ | ✘ | ✘ (#883: own ports only) | abstract |
| **Open Borders** | ✔ | **no supply, attrits like enemy land** (`permitted`) | ✘ | ✘ | ✘ (#883: own ports only) | abstract |
| war | ✔ | hostile: attrits | ✘ | ✘ | — | — |
| peaceful, closed | ✘ (egress only, #871) | hostile if standing there | ✘ | ✘ | — | — |
| unclaimed | ✔ | `unclaimed`: no supply, no attrition | own-tile rule | ✘ | — | — |
| city-state / barbarian owner | ✔ | hostile: attrits | ✘ | ✘ | — | — |

Reading the table:

- **Open Borders grants passage, not logistics.** `LandSupplyTerritoryClass` gained `permitted`,
  which attrits exactly like `hostile` (`advanceOverextensionStage` lists the attrition-free classes
  explicitly — `friendly`, `allied`, `unclaimed` — so a new class attrits until decided
  otherwise). No number was retuned: Open Borders' supply behaviour is bit-for-bit what it was
  when the treaty was inert (it was classified `hostile`); what changed is that the intent is now
  an explicit, tested class, the player is told why (`selected-unit-info.ts`), and the AI can value
  the treaty. Alliance is the *additional* value: no attrition on the ally's land.
- **Vassalage** joins alliance as `allied` (overlord and vassal are bound by protection). This is
  the only behavioural change in supply: units of either standing on the other's land no longer
  attrit.
- **Supply sources stay the civ's own** (`getCivSupplySourceCandidates`): no relationship — not
  even alliance — makes a partner's city or fort a source. Healing reads `tile.owner === civId`
  only; air basing requires the same owner; naval shore supply is the civ's own ships. Pinned by
  `tests/app/architecture-boundaries.test.ts` "#870". Do not add a treaty read to any of them
  without adding a row here first.
- **Trade routes** are abstract (`findPathToCity` measures a route between cities); caravans are
  civilian and exempt from border obedience (#871), so the route model is unchanged.
- **Naval port support (#883) is own ports only.** Open Borders and alliance grant *passage*, not replenishment: `getNavalPorts` reads the civ's own coastal cities, never a treaty. Air basing beyond same-owner stays #884.
- **AI:** `evaluateDiplomacy` proposes Open Borders only to a friendly civ (relationship >
  `OPEN_BORDERS_PROPOSAL_MIN_RELATIONSHIP`, 25, above the target's own consent floor of 20) whose
  border it can **see** (`getKnownSharedBorderOwners` — built from the civ's own visibility, never
  hidden ownership), never over an alliance proposal, never when already held. Thresholds are
  identical across difficulty tiers.
- **Treaty ending while units are inside:** #871's stateless egress decides movement; supply
  reclassifies the next round from the *current* relationship (Open Borders gone → `hostile`,
  the stage counter continues). Graceful egress does not preserve supply. Derived every call:
  nothing persisted, no cache.

**Rule:** any new support right (a new heal source, a new basing rule, a treaty-granted supply
source) adds a column or row here, reads `classifyTerritorialRelation` (never a treaty type
directly), and must not equate "may enter" with "is supported".

## Naval Operational Endurance (#883)

A warship or transport operating far from a friendly port gets worse; nothing about land supply
(`supply-system.ts`, `supply-naval.ts` — which projects supply onto *land* units) is reused.
One owner: `src/systems/naval-operations.ts` (geography, support, progression) over the light
leaf `naval-endurance.ts` (thresholds, participation, status/penalties from the persisted
history). Consumers read facts, never thresholds: combat (`combat-context.ts`, fact key
`naval-operations`, `sourceVisibility: 'owner'`), the per-turn movement allowance
(`resetUnitTurn`), the AI withdrawal rule (`rankWithdrawals`), the selected-unit panel.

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

Only major-civ warships and transports participate (`unitParticipatesInNavalOperations`);
traders, minor civs, pirates and beasts never do. Support is derived each round from *current*
city ownership, so a captured or razed port stops supporting the fleet immediately. Only
`Unit.navalOps.awayTurns` persists; absent (every pre-#883 save) means ready, and malformed
values read as ready, so no migration or version bump (`ADDITIVE_WITHOUT_MIGRATION`). Difficulty
never changes any value above. Units never change owner except through city capture, which
removes them, so there is no captured-ship case.

**Rule:** a new fleet consequence (a heal change, an action restriction) reads
`getNavalOperationalState`/`getNavalEnduranceStatus`; it must not re-derive a threshold, and
air readiness (#884) gets its own owner rather than sharing this enum's mechanics.

## Air Readiness (#884)

Air basing already existed (`air-operations-system.ts`); #884 adds the missing multi-turn *tempo*
dimension. One owner: `src/systems/air-readiness.ts`. It is not `hasActed` (one mission per turn,
resets every turn) and not naval endurance (#883, distance-from-port) — it is a strain ledger that
only matters across turns. Persisted state is `Unit.airStrain` (absent = ready, malformed = ready, no
migration — `ADDITIVE_WITHOUT_MIGRATION`); status, base support and carrier limits are derived.

| Knob | Value | Meaning |
|---|---:|---|
| `AIR_WORN_AT` / `AIR_SPENT_AT` / `AIR_MAX_STRAIN` | 3 / 6 / 8 | Strain thresholds and cap |
| `AIR_MISSION_STRAIN` | strike 2, recon 1, patrol 1, interception 1 | Added by the mission executors via `withAirStrain`; rebase and intercept stance add none and pause recovery |
| `AIR_RECOVERY_PER_ROUND` | 2 | Idle round (no mission/rebase/stance) at a supporting base |
| `AIR_DEGRADED_BASE_RECOVERY` | 1 | Damaged city base (`city.hp` < `AIR_DAMAGED_BASE_HP` = 50) or carrier on **extended** #883 operations |
| depleted #883 carrier | 0 recovery, strikes denied | Read through `getNavalEnduranceStatus`, never a copy of its math |
| Worn / Spent | −10% / −20% combat; Spent cannot strike | Fact key `air-readiness`, owner-visible, in the one combat context (strikes, interception, city-strike damage) |

"Damaged base" uses the only persistent damage that exists today (city HP); no airfield-damage
system was invented. A captured aircraft comes up fresh; an evacuated one keeps its strain.
Support is the aircraft's own base only — Open Borders/alliance grant no air basing. Denial copy is
typed (`getAirMissionDenial`) and is what the panel shows; the AI consults the same gate (spent wings
stay grounded, impaired bases trigger a rebase to a healthy one) with no extra range or free recovery
at any difficulty.

**Rule:** a new aircraft mission adds a row to `AIR_MISSION_STRAIN` and calls `withAirStrain` in its
executor; a new recovery modifier lives in `getAirBaseSupport`.

## Governor Inventory (#928)

Governors are an abstract, capped administrative slot — **not** a unit and
**not** a dynasty/great-person character (both out of scope per this arc's own
non-goals). "Capped set of assignable administrators" is answered by spending
#987's existing governance capacity/load resource (`governance-capacity.ts`)
rather than a second, parallel scarcity counter — the issue's own cross-link
note: "a governor assignment is a capacity expenditure under a posture".

| Knob | Value | Meaning |
|---|---:|---|
| `GOVERNOR_LOAD_COST` | 2 | Governance load one assignment consumes — heavier than a policy's 1, reflecting a bigger one-city administrative commitment. |
| `GOVERNOR_UNREST_RELIEF` | 6 | Flat unrest-pressure relief on the governed city, as its own `'Governor'` row in `getUnrestPressureBreakdown` — independent of the #927 ladder's own rows/formulas. |
| `GOVERNOR_REASSIGNMENT_LOCK_TURNS` | 5 | Anti-thrash lock in either direction (assign or remove), same rationale as `GOVERNANCE_POLICY_LOCK_TURNS`/`FEDERALISM_LOCK_TURNS` — makes placement "a real decision" rather than a free per-turn optimization. |

`assignGovernor` / `removeGovernor` / `moveGovernor` (`governor-system.ts`) are
the only mutation paths and are the sole place capacity/lock validation
happens. A city losing its owner (captured, razed) needs **no** teardown code:
every reader (`getGovernanceLoad`, the `'Governor'` relief row, the
presentation layer) filters a `civ.governorAssignments` entry to
`state.cities[cityId]?.owner === civId`, so a stale assignment on a city the
civ no longer owns is already inert — the former owner's capacity frees up
automatically, and the captor never inherits it, matching Regional Capital's
"captor does not inherit it" precedent with zero capture-path code.

**Rule:** any change to governor scarcity, cost, or relief must update this
table, and must not introduce a city-id or civ-id branch anywhere in
`governor-system.ts`, `governance-capacity.ts`, `basic-ai.ts`, or
`governance-panel.ts`.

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

## Production Overflow: Carry-Forward, One Turn's Worth (#1426)

`resolveCompletionCarry` (`src/systems/city-turn.ts`) is the one statement of what survives a completion, read by
`completeCityProductionItem`/`processCity` and by the player preview (`getProductionDecision().overflow`). For every
civilization, human, AI or city-state, at every difficulty:

| Rule | Value |
|---|---|
| Completions per city per turn | **1** (unchanged; the one-item contract stays) |
| Kept after a completion | `min(progress + yield − cost, yield)`: the leftover, capped at this turn's output |
| Where it goes | The city's stored progress: the next queued item, or whatever is enqueued later (an empty-queue enqueue keeps progress) |
| Forfeited | Leftover above the cap. It is always progress stored *before* this turn (lumps, earlier carry), never this turn's output |
| 3D Printing (`FORFEITED_PRODUCTION_GOLD_TECH`) | Forfeited production becomes gold at `FORFEITED_PRODUCTION_GOLD_RATE` = **0.25**, `floor`ed (`forfeitGoldBonus`, credited with the turn's income) |

Accounting: this turn's output still satisfies `produced = appliedToBuild + carriedOver + convertedGold +
convertedScience + discarded`; `forfeitedStored` and `forfeitedGold` are reported beside it, never inside it (the gold
must not be added to `convertedGold`). Why one turn: an uncapped carry plus one item per turn banks production without
limit (the pre-#1426 3d-printing rule held 1136 after 8 turns of re-queued cheap units and could pour it into a wonder);
the cap bounds every lump and every carry to a one-turn head start. The rate stays below idle conversion's 1:1, and a
round trip through rush-buy (2.5 gold per production) returns 10%, so it is never a production engine.

**Exceptions, deliberately:** a legendary wonder completes in `legendary-wonder-system.ts` and keeps nothing (the
preview says its surplus is lost); a rush-buy completion pays exactly what remains and carries nothing. Changing the
active item still erases stored progress (`planning-system.ts`), with the existing warning.

**Rule:** a new completion path asks `resolveCompletionCarry` rather than resetting or keeping progress itself, and a
new overflow consequence is a row here.

For production choices and ETAs, use `estimateCityBuildOutput` for the output a build could receive. The current
yield projection reports where output goes now, including idle conversion. Starting a build makes that conversion
dormant. An item entering an empty queue inherits the city's stored progress. A forecast through several queue
entries must allow at least one turn per completion and pass the remaining progress through
`resolveCompletionCarry` at each ordinary completion. Cover a converting city and a queue with enough stored
progress to finish its head immediately when changing these forecasts.

## Production Cost Context (#984)

Every production cost in the game is one function of one input:

```ts
getProductionCostForItem(itemId, buildProductionCostContext(state, civId, cityId))
```

`buildProductionCostContext` (`src/systems/production-cost-context.ts`) is the
only place a production cost's inputs are derived from state. Callers name the
state, the owning civilization and the host city; they never decide which era,
tech list, national projects, resources, material substitution or reward charges
belong in a cost.

**`era` is always `resolveCivilizationEra(civ.techState.completed)` — the owning
civilization's own technology-derived era, typed `CivilizationEra`.** `state.era` is *World Age*: the era
a **majority** of living civilizations has reached (`resolveWorldAge`). For a
civ behind the curve the two differ by more than 2x, and `SETTLER_COST_BY_ERA`
turns that straight into a wrong price. `resolveCombatEra` and
`resolveNeutralPressureEra` (`src/systems/era-resolution.ts`) deliberately blend
or fall back to World Age; they are unrelated to production cost, leave them
alone.

**Every field of `ProductionCostContext` is required.** Absence must be written
explicitly (`city: null`, `bonusEffect: undefined`). This is deliberate: MR12's
national-project discount and #984's era both escaped through an *optional* key
that a caller simply never wrote, and neither the compiler nor a test could see
it. Adding a new cost input means adding a required key, which makes every
construction site a compile error until it is considered.

Enforced by `tests/systems/production-cost-context.test.ts`:

| Rule | Why |
|---|---|
| Only `city-production-cost.ts` (owner), `city-turn.ts` (completion threshold) and `production-cost-context.ts` may reference `getProductionCostForItem`; the `city-system.ts` barrel re-exports it | the raw formula is not a gameplay entry point |
| Only `minor-civ-economy-system.ts` may call `createProductionCostContext` | a minor civ has no `Civilization` record to derive one from — it supplies a synthetic tech band and local pressure era. This is the single documented exception |
| No file that touches a production cost may write `era: <something>.era` | the acceptance criterion from #984 |

`processCity` takes the context and reads `era`, `completedTechs` and
`availableResources` back out of it for queue eligibility as well, so the
threshold a city completes at and the cost every panel, quote, projection and AI
candidate displays cannot diverge.

**Difficulty-invariant.** Explorer / Standard / Veteran change neither a
production cost nor its legality. Challenge profiles may change *what the AI
chooses*; they never change what an item costs.

## National Project Lifecycle Contract

- **Build window:** available during `homeEra` and `homeEra + 1` only. Hidden from production queue when `currentEra > homeEra + 1`.
- **Yield multiplier** based on `currentEra - eraBuilt`:
  - 0 or 1: 1.0 (full)
  - 2: 0.5 (fading)
  - ≥ 3: 0.0 (expired — building removed, `city:national-project-expired` event fired)
- A civ may not queue a national project it has already built or already queued in another city (`uniquePerEmpire: true`). All production and recommendation paths must use `getReservedNationalProjectKeys`.
- National-project `yields` are display/balance metadata only; `calculateCityYields` must not apply them to the host city. Active effects enter the economy exactly once through `getNationalProjectCivYieldBonus`.
- UI must show `(fading)` label when multiplier is 0.5.
- Build UI must label national-project yield numbers as empire-wide so they cannot be mistaken for host-city yields.

## Milestone National Projects (#591 MR4)

`NationalProject.milestone?: true` marks a one-time permanent-trigger project (e.g. Sacred Council):
- Buildable from `homeEra` onward — **no upper build-window bound** (`getAvailableBuildings` and the
  belt-and-suspenders dequeue guard in `processCity` both skip the `homeEra + 1` upper check for
  milestone NPs).
- **Never expires** — `expireNationalProjects` skips milestone NPs unconditionally, regardless of
  era delta. The building stays in `city.buildings` and `builtNationalProjects` forever.
- **No `civYieldBonus`/`cityYieldBonus`** — its effect is a one-time state-mutating side effect
  (e.g. founding a religion), not an ongoing yield. Enforced by `national-project-balance.test.ts`.
- Still `uniquePerEmpire: true` — one per civ, same as every other national project.

## National Project Production Discounts

MR12 added a second class of national-project effect distinct from `civYieldBonus`: empire-wide *production cost discounts* (e.g. Tribal Muster Ground: era-1/2 melee units train 10% cheaper). These are cost multipliers, not yields, so the yield ceilings above do not apply to them — but they have their own rules:

- Defined in `NP_PRODUCTION_DISCOUNTS` in `src/systems/city-production-cost.ts` (#1008), a data table (`{ nationalProjectId, appliesTo, discount }`) consumed generically by `getNationalProjectDiscountMultiplier`. **Add a new discount by appending a row — never add another `if (project.id === '...')` branch to that function.** The whole point of the table is that a new discount NP requires zero changes to the resolver.
- `appliesTo` is either a `UnitClass` (checked via `UNIT_CLASS_BY_TYPE`, e.g. `'gunpowder'`, `'siege'`) or an explicit `UnitType[]` for discounts that don't map to one class (e.g. `ERA_1_2_MELEE_UNIT_TYPES`). Prefer the class form — it stays correct if new units are added to that class later; only use an explicit list when the discount's boundary is genuinely not a `UnitClass` (era-scoped melee is the only current example).
- Discounts are fade-scaled by the project's `fadeMultiplier` (same 1.0 / 0.5 / 0.0 curve as yields) and are **multiplicative** with building discounts and tech discounts — not `Math.min`'d like same-class building discounts are. See `tests/systems/city-system.test.ts` "MR12 — national-project production discounts" for the exact-value regression.
- Discounts reach a cost through the canonical production-cost context (see "Production Cost Context" below), which derives `activeNationalProjects` from `getActiveNationalProjectsForCiv` for you. MR12 shipped this as a per-caller option that five call sites had to remember; #984 found `processCity` — the threshold a city actually completes at — had never been one of them, so a discounted unit was displayed at the discounted price and produced at the full one. Do not reintroduce a per-caller option.

## Great General Specialty Bounds (#885)

`src/systems/great-general-specialties.ts` gives authored Generals a bounded
mechanical identity via a reusable typed specialty catalog.
`resolveGeneralMechanics(def)` is the ONLY place divergence is applied; every
ability / AI / UI consumer reads it (never a raw `GeneralDefinition` field or a
magnitude constant). Enforced by `tests/systems/great-general-specialties.test.ts`
and `tests/systems/great-general-specialty-balance.test.ts`.

| Dimension | Baseline | Min | Max |
|---|---|---:|---:|
| commandRange | 2 | 1 | 3 |
| commandCapacity | 3 | 2 | 4 |
| maxCommandCharges | 3 | 2 | 4 |
| cooldownTurns | 10 | 7 | 13 |
| rally.healAmount | 30 | 20 | 50 |
| lastStand.defenseMultiplier | 1.15 | 1.10 | 1.30 |
| lastStand.durationTurns | 2 | 2 | 3 |
| seize.extraTargets | 0 | 0 | 1 |
| breach.durationTurns (#939) | 0 (no Breach) | 0 | 2 |

**Rules for a new specialty or a change to an existing one:**

- Every non-`generalist` specialty MUST have >= 1 dimension better AND >= 1 worse
  than baseline (no strict upgrade), and MUST NOT Pareto-dominate another
  specialty or `generalist`. `great-general-specialties.test.ts` enforces both.
- Last Stand **radius** and passive-stabilization magnitude are NOT specialty
  dimensions (radius 2 is too swingy; passive stabilization has no magnitude and
  is a *supply* mechanic, unrelated to #919's unrest-relief ceilings).
- `cooldownTurns` documented floor is 7; the resolver also hard-clamps every
  field (range/capacity/charges/cooldown >= 1, heal >= 0). Never `cooldown 0`.
- Generated officers (#888) and the universal fallback commanders
  (`gen_universal_*`, `gen_hannibal`, `gen_thessaly`) stay `generalist`.
- Adding a specialty = one `GENERAL_SPECIALTIES` entry + `GENERAL_SPECIALTY_ASSIGNMENTS`
  edits + one `case` in `specialtyNeed` (`ai-general-command.ts`; owned units and fog-safe
  hostiles only, capped, never difficulty — without it the AI never seeks the specialty out)
  + a scenario in `great-general-specialty-balance.test.ts` and an AI pick test. NEVER a
  change to an ability consumer, NEVER a General-ID branch.
- **A signature command (#939).** A specialty may also carry a command of its own, as the
  Siegemaster does (`breach.durationTurns > 0`, see "Breach the Walls" below). It still reads
  only `resolveGeneralMechanics`, still spends the one shared charge/cooldown, and a General
  without it is refused by the same legality function the panel and AI ask (`getBreachPreview`).
  A new signature command needs its own `GeneralAbilityKind`, effect, sound and `touchedUnits`/
  moment row (`great-general-content.md`), a paired preview/executor in
  `great-general-abilities.ts`, and an AI evaluator; never a General-ID branch.
- Keep each non-generalist specialty at 4–7 Generals; take assignments from the larger groups.
- Re-run `great-general-specialty-balance.test.ts` — each specialist must still
  win its intended scenario and no specialty may win all of them.

### Breach the Walls (#939)

The Siegemaster (Mehmed, Alexander, Suvorov, Nebuchadnezzar) is the sixth specialty and the first with a
signature command. Cost: a 12-turn cooldown and a weaker Last Stand (1.10). Everything about a breach lives in
`src/systems/city-breach.ts` (the one definition of "breached") and is consumed, never re-derived, by the siege code:

| Knob | Value | Meaning |
|---|---:|---|
| `breach.durationTurns` | 2 | The turn it is issued and the next one. `City.breach.expiresTurn = turn + 1`; swept at the end of the round that reaches it (`expireCityBreaches`, beside the HP regeneration), so presence means active |
| garrison mitigation | 0.5 → 1 | A deliberate bombardment fires through a garrison at full strength instead of half (breaching civ only) |
| counter-fire | → 0 | Walls do not shoot back at the breaching civ: bombardment (preview and shot) and the assault counter-fire |
| `CITY_BREACH_ASSAULT_MULTIPLIER` | 1.2 | The breaching civ's land assault strength, inside `calculateCityAssaultStrengths`, so every preview, executor and AI evaluation agrees |

It deliberately changes **none** of the #974 ceilings: the 20 HP/turn bombardment cap, capture legality (adjacent
only, ungarrisoned, major owner), the defense floor and counter-fire against other civs are untouched, so a siege still
takes at least five turns. It is owner-scoped (`byCivId`), difficulty-invariant and additive on the save (an optional
`City.breach`; a save without it loads and processes a round unchanged, pinned in `city-breach.test.ts`). Legality:
a visible, hostile city within command range whose walls are not already open to this civ (`getBreachTargetCityIds`).
A new effect of a breach adds a row here and is read through `isCityBreachedBy`; never a General-ID branch.

## Special Building Rules

Special buildings (those with `requiresBuildings` chain prereqs or `coastalRequired`) may have **two yield types** — the condition is the balancing constraint. No ceiling applies beyond common sense (compare to similar-era wonders for reference).

## Adding New Content — Checklist

When adding a new wonder, national project, or special building in any future era:

- [ ] Wonder: `civYieldBonus` no single key > 6; ≤ 2 keys; no per-city scaling (or add to allowlist)
- [ ] National project: single yield type preferred; total ≤ era ceiling; no `cityYieldBonus`; no per-city scaling (or add to allowlist)
- [ ] National project: AI/player availability uses the shared reserved-project set; UI labels its yields as empire-wide
- [ ] Wonder/project: definition-driven AI eligibility and global/self-competition tests cover the new entry without ID-specific AI branches
- [ ] Any movement bonus: update the stacking inventory table above; confirm total ≤ +2 empire-wide for affected unit class
- [ ] National project production discount (new class, see above): append a row to `NP_PRODUCTION_DISCOUNTS`, don't branch; price it through the canonical production-cost context so every consumer picks it up at once
- [ ] Run `yarn test` — `national-project-balance.test.ts` and `wonder-definitions.test.ts` will fail if ceilings are exceeded

## Pacing Regression Prevention

- Any MR that adds or activates a new economy-affecting bonus (tech yield, building
  yield, wonder yield, national-project yield) MUST re-run
  `tests/systems/pacing-audit.test.ts`'s full-catalog outlier gate before merging.
- If the change shifts a reference-economy era snapshot's output (see
  `tests/systems/pacing-reference-economy.test.ts`), the PR must include the updated
  snapshot numbers and a one-line justification, not just a passing test — this is the
  seam future MRs go through instead of silently drifting pacing the way MR4–6 did
  (see issue #481 for the incident this rule prevents).
- The reference-economy fixture has three views. `'bounded'` and `'maximal'` retain their legacy
  single-city, strictly-prior-era arrival convention: bounded admits only recently gated
  buildings, while maximal admits every eligible building (a completionist playstyle, not a
  corner case). `'representative'` is a diagnostic-only, mixed-age 1/3/5/7/9-city cohort that
  follows the live personal-era resolver and spends a bounded production share on neutral
  infrastructure. It reports aggregate and average outputs; it never supplies runtime AI,
  difficulty, UI, save, or player behavior.
- `RESEARCH_OUTPUT_BY_ERA` targets **`'maximal'`**, never bounded or representative: tuning
  against the lower bounded output would let a completionist empire blow through late-game tech
  far faster than the target window, which is exactly the "feels automatic" failure the pacing
  design doc warns about. The legacy and canonical representative snapshots are pinned by
  `tests/systems/pacing-reference-economy.test.ts`. Do not quietly change which profile
  `RESEARCH_OUTPUT_BY_ERA` targets without updating that file's comments and re-running the
  full outlier gate (era 10-12 tech costs will shift; that cascade is expected, not a sign
  something broke).
- Any representative route-selection, cohort, infrastructure-share, scoring-weight, or
  aggregation-scope change must update the canonical 60% snapshot with a concise justification,
  retain the 50/70% sensitivity invariants, and re-run the full-catalog outlier gate. Do not use
  a representative snapshot change to justify a pacing retune without explicit approval.
- That same test file also gates the era-over-era output growth ratio (currently capped at 3x)
  for both profiles. This is a guardrail against a repeat of the MR13 review finding: a bug in
  building-eligibility logic can silently produce runaway output that only becomes visible once
  it cascades into hundreds of tech-cost changes. If you touch `eligibleBuildingIds` or either
  profile's derivation, this test should be the first thing you check.

### Future-era research pacing checklist (#917)

Before adding an authored technology era, the change must add all of the following in the same
delivery:

- explicit tall, standard, and wide city-count plus infrastructure-share scenario data;
- deterministic aggregate-output pins, including the research-arrival feedback path;
- a complete all-era cost audit and continuity row from `yarn research:pacing-report`;
- useful-lifetime coverage based only on explicit `upgradesTo` edges, with a typed terminal or
  domain-transition reason for every deliberate exception; and
- migration analysis whenever an existing persisted `Tech.cost` changes. A new era alone needs
  no migration, but an old active technology whose cost changes must preserve its percentage
  progress through a new schema migration.

`requireResearchPacingScenario` must fail loudly for an authored era missing this data. Do not
borrow the final known era's profile for a cost recommendation, audit, or report.

## Tech Effects: Strategic Choice, AI Value and Hidden Couplings (#420)

`docs/tech-strategic-choice-audit.md` (generated, pinned by `tests/systems/tech-strategic-audit.test.ts`) is the
per-tech inventory. Working rules that came out of converting flat yields:

- **Replace a flat bonus with an amount-preserving conditional one.** A `+N per city` tech becomes `+N in cities
  with the building the tech is about` (or per such building, per population step, per route), sized so a city that
  made the choice earns what the flat bonus gave it. The science and production reference economy
  (`tests/systems/pacing-reference-economy.test.ts`) feeds `RESEARCH_OUTPUT_BY_ERA`, so a change that moves
  the maximal profile outside the era 10-13 tolerance is a pacing change and needs a decision, not a snapshot edit.
  No shipped tech pays an unconditional percentage any more: the production pair (`mass-production`,
  `parliamentary-reform`) became Factory- and forum/courthouse-conditioned in #1340, and the science pair (`rationalism`,
  `pragmatism`) became per-science-building and 12-building-city rows in #1341. A flat per-building row cannot follow a
  percentage's growth across eras 10-13, so size science replacements against the maximal profile's four-era curve,
  not one era. The `empirePercent` kind remains as vocabulary (tests use synthetic rows).
- **The AI sees a tech's own effect rows.** `evaluateAITechCapabilities` adds `getTechEconomicEffectValue`
  (yield and cost-discount rows, capped at 3) and `getTechCombatEffectValue` (combat rows, capped at 0.5). It is
  state-independent and reads only the public catalog. A new table row is valued automatically; effects owned by
  bespoke code are valued only through the unlocks that carry them.
- **Player-facing text is not an input to pacing (#1319).** A tech's research-pacing scope is its own `pacing`
  block or an entry in `src/systems/tech-pacing-scope.ts` (no default; a tech with neither throws).
  `tests/systems/research-pacing-explicit-scope.test.ts` pins every tech's band, scope, multiplier and recommended
  cost against `tests/fixtures/research-pacing-characterization.json` and proves rewording `name`/`unlocks` moves
  nothing. A new authored tech must be added to the scope table or given a `pacing` block, and choosing a scope is
  about what the tech is for (military = unit-centred, city = building-centred, empire = otherwise), not its copy.
- **A tech's text must be backed by a mechanic** (`content-description-honesty.md`): the audit lists the claims
  with no table effect and no code owner. `tests/systems/tech-strategic-validation.test.ts` also fails when a
  yield row's label quotes a number its tech text does not (the check that would have caught Arms Control's
  "+5 gold" text over a +2 row), when a condition names a building that does not exist, and when a repeated niche
  appears that is not in its reviewed list.
- **Open follow-ups from the #420 arc:** percentage techs pinned into the reference economy (#1311, done), repeated
  niches (#1315), bespoke-effect AI valuation (#1316), warfare ideas that need their own subsystem (#1317),
  Era 12-13 reference flats (#1318), explicit pacing scope instead of text inference (#1319), AI-round
  economy-call attribution (#1320).
