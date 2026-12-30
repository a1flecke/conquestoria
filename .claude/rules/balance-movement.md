---
paths:
  - "src/domain/units/movement*.ts"
  - "src/domain/units/road*.ts"
  - "src/domain/units/unit-reset.turn.ts"
  - "src/domain/units/unit-creation.commands.ts"
  - "tests/domain/units/road*"
  - "tests/domain/units/movement*"
  - "tests/systems/unit-movement*"
  - "src/domain/logistics/supply-sources.queries.ts"
  - "src/domain/civs/civ-definitions.catalog.ts"
  - "src/domain/research/tech-definitions*.ts"
  - "src/domain/production/legendary-wonders.*.ts"
  - "src/domain/world/natural-wonders*"
  - "src/systems/national-project*"
  - "src/domain/generals/great-general-abilities.queries.ts"
  - "tests/systems/great-general-mr4-invariants.test.ts"
  - "tests/systems/movement-resolver.test.ts"
---

# Balance: Movement Bonus Stacking

Every source of extra movement and how they stack. Movement is the easiest stat to break.

The balance rules are split by subsystem into `.claude/rules/balance-*.md` (#2005).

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

**Roads discount, they don't stack:** entering a `hasRoad` tile always costs 1 movement, or 0.5 if the moving unit's owner has `military-logistics` **or** `railway-expansion` — never both at once (0.5 is the floor, not 0.25). See `tests/domain/units/roads.test.ts` for the explicit no-stack regression.

**Why Road Corps and National Railway don't grant movement:** early drafts gave both +1 road movement, which stacked to +2 on roads for an era 3–8 overlap window. Both were revised to non-movement effects to respect this policy.
