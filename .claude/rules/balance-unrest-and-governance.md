---
paths:
  - "src/domain/governance/faction-*.ts"
  - "src/domain/governance/governance-*.ts"
  - "src/domain/governance/governor.queries.ts"
  - "src/systems/unrest-*.ts"
  - "src/domain/production/buildings.catalog.ts"
  - "src/engine/ai/ai-production*.ts"
  - "src/engine/ai/ai-research.ts"
  - "src/engine/ai/ai-tech-bespoke-value.ts"
  - "src/engine/ai/ai-governance-turn.ts"
  - "src/adapters/ui/governance-panel.ts"
  - "tests/systems/faction-*"
  - "tests/systems/governance-*"
  - "tests/systems/governor-*"
  - "tests/engine/ai/ai-production*"
---

# Balance: Happiness, Unrest Relief and Governance

Happiness sources, the unrest-relief ladder, Appease vs Concede, governance policies and governors.

The balance rules are split by subsystem into `.claude/rules/balance-*.md` (#2005).

Inventories (happiness sources, the relief ladder with its formulas, Appease vs Concede, capacity and load):
`docs/unrest-and-governance-reference.md`. Values: `docs/balance-knobs.md`.

## Happiness Inventory
- Happiness reduces unrest pressure at 2 per point (`faction-pressure.ts`). A new happiness source (building, wonder,
  tech, resource) adds a row to the reference doc and stays at **+1 per single source** unless a documented gameplay
  reason requires more.

## Unrest Relief Inventory
- Distance-from-capital and overextension pressure are deliberate and permanent: a wide empire is meant to feel scale.
  Each era where they bite gets a **bought** counter, the administration ladder (#919).
- **Any new distance / overextension / unrest-relief source** (a ladder rung, a governor, anything else) adds a row to
  the reference doc **and** registers an `UnrestReliefSource` in `UNREST_RELIEF_SOURCES` (`faction-relief.ts`), keyed
  to `buildingId` or `researchUnlockTechId`, so the AI values it generically (`unrestReliefScore` in `ai-production.ts`,
  `unrestReliefTechBonus` in `ai-research.ts`). It emits its own negative row; it never edits the positive-row formulas.
- It keeps a **residual floor** (the `COURTHOUSE_SPRAWL_FLOOR` pattern: scale always costs something) and never relieves
  more sprawl than the city has. Rungs are evaluated in ladder order, each capped by what the earlier ones left.
- Relief is owner-scoped (hot seat), difficulty-invariant and derived from existing state, so it needs no migration.
  Road & Post counts only continuous completed roads the city's owner holds. A Regional Capital lost to capture or
  razing is removed from the former owner; a captor never inherits it.

## Unrest Instant-Action Costs (Appease vs Concede)
- Appease (`appeaseFaction`) and Concede (`concedeToMovement`) must stay a **real choice**. **Invariant (#918):**
  `getConcessionCost(state, city) > getCityAppeaseCost(city)` for every city size, discounted or not, so
  `CONCESSION_COST_MULTIPLIER_CIVICS` stays `> 1` (`faction-system.test.ts`, "never costs the same as or less than
  Appease …").
- Both costs and effects are difficulty-invariant (the challenge profile scales pressure only). The AI appeases through
  the shared helper and never concedes, which stays rational while the invariant holds.

## Governance Policy Inventory (#987)
- A policy is a player choice with a tradeoff: a flat, attributable unrest row plus a governance-load cost. It does not
  touch the relief ladder or `UNREST_RELIEF_SOURCES`.
- Load is distance sprawl (`getGovernanceLoad`), deliberately not a flat per-city charge, so large empires can still use
  capacity; capacity (`getGovernanceCapacity`) is structural only.
- `setGovernancePolicy` (`governance-policy-system.ts`) is the **only** mutation path: it refuses a policy that would
  push load over capacity and applies the toggle lock in either direction.
- Posture is not a field: `'autonomous'` is exactly `civ.federalismEnabled === true`, toggled through
  `setFederalismStance` / `canToggleFederalism`.
- **A new policy is one `GOVERNANCE_POLICY_DEFINITIONS` entry**, with no policy-id branch in `faction-pressure.ts`,
  `faction-relief.ts`, `governance-capacity.ts`, `ai-governance-turn.ts` or `governance-panel.ts`.

## Governor Inventory (#928)
- A governor is an abstract, capped administrative slot (not a unit or a character) that spends #987's capacity and
  load; its relief is its own `'Governor'` row.
- `assignGovernor` / `removeGovernor` / `moveGovernor` (`governor-system.ts`) are the only mutation paths and the only
  place capacity and lock validation happen.
- A captured or razed city needs **no** teardown: every reader filters `civ.governorAssignments` to
  `state.cities[cityId]?.owner === civId`, so the former owner's capacity frees and the captor inherits nothing.
- A change to governor cost or relief regenerates `docs/balance-knobs.md`; no city-id or civ-id branch in
  `governor-system.ts`, `governance-capacity.ts`, `ai-governance-turn.ts` or `governance-panel.ts`.
