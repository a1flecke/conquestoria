---
paths:
  - "src/systems/faction-*.ts"
  - "src/systems/governance-*.ts"
  - "src/systems/governor-*.ts"
  - "src/systems/unrest-*.ts"
  - "src/systems/city-building-catalog.ts"
  - "src/ai/ai-production*.ts"
  - "src/ai/ai-research.ts"
  - "src/ai/ai-tech-bespoke-value.ts"
  - "src/ai/basic-ai.ts"
  - "src/ui/governance-panel.ts"
  - "tests/systems/faction-*"
  - "tests/systems/governance-*"
  - "tests/systems/governor-*"
  - "tests/ai/ai-production*"
---

# Balance: Happiness, Unrest Relief and Governance

Happiness sources, the unrest-relief ladder, Appease vs Concede, governance policies and governors.

The balance rules are split by subsystem into `.claude/rules/balance-*.md` (#2005).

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
