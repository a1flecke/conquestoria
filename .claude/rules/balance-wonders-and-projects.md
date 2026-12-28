---
paths:
  - "src/domain/production/legendary-wonders.*.ts"
  - "src/domain/world/natural-wonders*"
  - "src/systems/legendary-wonder-system.ts"
  - "src/systems/national-project*"
  - "src/domain/production/buildings.catalog.ts"
  - "src/domain/production/production-cost.queries.ts"
  - "src/systems/city-production-eligibility.ts"
  - "src/systems/world-race-definitions.ts"
  - "src/systems/event-chain-definitions.ts"
  - "src/systems/crisis-interaction-definitions.ts"
  - "src/systems/unrest-guidance.ts"
  - "src/core/types.ts"
  - "src/engine/ai/ai-resource-marketplace.ts"
  - "tests/systems/national-project*"
  - "tests/domain/world/natural-wonders.catalog.test.ts"
  - "tests/domain/production/legendary-wonders.catalog.test.ts"
  - "tests/systems/city-system.test.ts"
---

# Balance: Wonder and National Project Rewards

Yield ceilings, the national-project lifecycle and production discounts, and the checklist for adding wonders, national projects or special buildings. `tests/systems/national-project-balance.test.ts` and `tests/domain/world/natural-wonders.catalog.test.ts` enforce the ceilings.

The balance rules are split by subsystem into `.claude/rules/balance-*.md` (#2005).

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

- Defined in `NP_PRODUCTION_DISCOUNTS` in `src/domain/production/production-cost.queries.ts` (#1008), a data table (`{ nationalProjectId, appliesTo, discount }`) consumed generically by `getNationalProjectDiscountMultiplier`. **Add a new discount by appending a row — never add another `if (project.id === '...')` branch to that function.** The whole point of the table is that a new discount NP requires zero changes to the resolver.
- `appliesTo` is either a `UnitClass` (checked via `UNIT_CLASS_BY_TYPE`, e.g. `'gunpowder'`, `'siege'`) or an explicit `UnitType[]` for discounts that don't map to one class (e.g. `ERA_1_2_MELEE_UNIT_TYPES`). Prefer the class form — it stays correct if new units are added to that class later; only use an explicit list when the discount's boundary is genuinely not a `UnitClass` (era-scoped melee is the only current example).
- Discounts are fade-scaled by the project's `fadeMultiplier` (same 1.0 / 0.5 / 0.0 curve as yields) and are **multiplicative** with building discounts and tech discounts — not `Math.min`'d like same-class building discounts are. See `tests/systems/city-system.test.ts` "MR12 — national-project production discounts" for the exact-value regression.
- Discounts reach a cost through the canonical production-cost context (see "Production Cost Context" below), which derives `activeNationalProjects` from `getActiveNationalProjectsForCiv` for you. MR12 shipped this as a per-caller option that five call sites had to remember; #984 found `processCity` — the threshold a city actually completes at — had never been one of them, so a discounted unit was displayed at the discounted price and produced at the full one. Do not reintroduce a per-caller option.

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
- [ ] Run `yarn test` — `national-project-balance.test.ts` and `natural-wonders.catalog.test.ts` will fail if ceilings are exceeded
