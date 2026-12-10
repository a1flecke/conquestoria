# Unrest and governance reference

The inventories behind `.claude/rules/balance-unrest-and-governance.md` (#2005): kept honest in the PR that changes what
they describe (the rule requires a row here for every new source). Numeric knobs are in the generated
`docs/balance-knobs.md`; the formulas are authoritative in the cited source.

## Happiness sources

Happiness reduces unrest pressure at 2 per point (`computeUnrestPressure` / `getUnrestPressureBreakdown`,
`faction-pressure.ts`).

| Source | Scope | Amount | Era active |
|---|---|---|---|
| Temple building | city | +1 | era 3+ (`philosophy`) |
| Amphitheater building | city | +1 | era 4+ (`drama-poetry`) |
| Monastery building | city | +1 | era 5+ (`monastic-orders`) |
| Concert Hall building | city | +1 | era 6+ (`baroque-music`) |
| Luxury resources (each type owned) | empire | +1 each | varies by resource |
| Beast-slayer's feast (Hunt crisis reward) | empire | +2 | temporary, 5 turns |
| Religious serenity (Serenity boon) | city (own-faith followers only) | +1 | era 3+ (Sacred Council + serenity boon chosen) |

## Unrest relief ladder (#919, #927)

`D` is the positive distance-from-capital row and `O` the positive empire-overextension row of
`getUnrestPressureBreakdown`; each rung emits its own negative row through `UNREST_RELIEF_SOURCES`
(`src/systems/faction-relief.ts`).

| Source | Building id | Rows it relieves | Formula (per city) | Era active |
|---|---|---|---|---|
| Courthouse | `courthouse` | Distance from capital, Empire overextension | `relief = min( round(0.5·distRow) + min(3, overextRow),  max(0, (distRow + overextRow) − 2) )` | era 2+ (`magistracy`) |
| Military Administration | `military-administration` | War weariness, Recent conquest | `relief = min(8, max(0, warRow − 4)) + min(10, max(0, conquestRow − 8))`; combined relief is at most `18` | era 3+ (`civil-service`) |
| Road & Post Network | — | Distance from capital | For an owned-road connection to the capital: `min(round(0.35·D), 6, max(0, D−4), max(0, D+O−2−courthouseRelief))` | era 4+ (`military-logistics`) |
| Regional Capital | `regional_capital` | Distance from capital | For one completed owner-held non-capital seat: `min(D−nearestSeatPressure, 10, max(0, D+O−2−courthouseRelief−roadPostRelief))` | era 4+ (`political-philosophy`) |
| Bureaucracy | — | Empire overextension | Recompute overextension with `OVEREXTENSION_FREE_CITIES + 3`: `raw = O − hypotheticalO`; `relief = min(raw, 9, max(0, D+O−2−courthouseRelief−roadPostRelief−regionalCapitalRelief))` | era 5–6+ (`separation-of-powers`) |
| Railway Administration | — | Distance from capital | Requires Road & Post Network already active (`military-logistics` + owned-road connection) plus `railway-expansion`: `relief = min(round(0.2·D), 4, max(0, D+O−2−courthouseRelief−roadPostRelief−regionalCapitalRelief−bureaucracyRelief))` | era 7+ (`railway-expansion`) |
| Federal Autonomy | — | Empire overextension | Persistent civ toggle (not automatic): `raw = max(0, O − bureaucracyRelief)`; `relief = min(raw, max(0, D+O−2−courthouseRelief−roadPostRelief−regionalCapitalRelief−bureaucracyRelief−railwayRelief))`. Costs 20% of positive gold income per turn while enabled (`FEDERALISM_REMITTANCE_LOSS_FRACTION`); toggling either direction locks further toggles for `FEDERALISM_LOCK_TURNS` (8) turns. | era 10+ (`decolonization`) |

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

## Appease vs Concede (`faction-commands.ts`)

| Action | Cost | Immediate effect | Persistent effect | Repeat limit |
|---|---|---|---|---|
| Appease (`appeaseFaction`) | `getCityAppeaseCost` = `population × 15` | partial: `-2` unrest turns, revolt→unrest, clears spy pressure — does **not** clear unrest | none | once per city per turn |
| Concede (`concedeToMovement`) | `getConcessionCost` = `population × 15 × CONCESSION_COST_MULTIPLIER` (2), or `× CONCESSION_COST_MULTIPLIER_CIVICS` (1.5) with a current-era civics-track tech | full clear | `CONCESSION_IMMUNITY_TURNS` (15) of no new unrest, incl. contagion spread | none |

## Governance capacity and load (#987)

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
