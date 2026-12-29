---
paths:
  - "src/**"
---

# End-to-End Feature Wiring

## Never compute without rendering
- If you calculate data (e.g., movement range, attack targets, fog of war), it MUST be passed to the renderer and visually displayed
- If you create a utility function, it MUST be called from at least one code path — dead code is a bug
- **Informational spy missions** (the payoff is "the player learns X"): persist a small snapshot-only report on the
  *acting* civ's `EspionageCivState` in `espionage-turn.ts`'s `mission_succeeded` case, notify the player, and render it
  in `espionage-panel.ts`. A result attached only to `espionage:mission-succeeded` reaches nobody: that event has no
  listener. Pattern: `espionage-system.test.ts` "informational mission report persistence".
- After implementing any system logic, trace the data flow: **state → compute → UI/renderer → user sees it**
- If you extract or add a replacement UI helper for an existing player-visible flow, wire the real entry path to that helper in the same change. Shipping the old inline flow while the new module sits unused is still a broken feature.
- For extracted entry flows, tests must cover real interaction behavior, not just isolated render shape. A passing test that never exercises the live path or callback contract is insufficient.
- If an extraction exposes an existing bug in the inherited flow, do not freeze that bug in place under the banner of parity. Either fix it in the same change or stop and get a user decision on whether to defer it into a documented follow-up issue with reproduction details and the intended fix.

## Every user action needs visible feedback
- Combat must show what will happen BEFORE it happens (preview panel with Attack/Cancel)
- Movement must show where the unit CAN move (highlighted hexes)
- Building must show what it does (yields, description) at the point of selection
- Errors and state changes must be communicated visually, not just logged to console
- Movement failures returned by shared movement helpers must show a player-facing warning and must not trigger movement animation.
- Cargo state changes such as load/unload must visibly refresh the selected-unit panel and play/use the same feedback path as other unit actions.

## Coordinate transforms must be end-to-end
- If the map wraps horizontally, wrapping must be applied in BOTH rendering (ghost tiles) AND input (coordinate normalization)
- If a coordinate system conversion exists (hex ↔ pixel ↔ screen), verify all three directions work

## Shared State Mutations must be actor-complete
- If a gameplay consequence can be triggered by both the human player and AI or turn processing, the mutation must live in a shared system helper rather than only in `main.ts`
- History/progression rules such as kills, captures, quest progress, and wonder race updates must be wired through every real execution path, not just the UI interaction path
- Add at least one parity regression covering the human path and one non-human path for any new shared consequence

## Transition Events must be transition-owned
- If a feature emits events on state transition, add a regression proving the event fires exactly once across repeated turns/renders and does not recur from steady-state scans.
- Prefer returning explicit transition payloads from the mutating helper over re-deriving one-time events by re-reading final state.

## Trainable units must be wired end-to-end

Each wiring for a `TRAINABLE_UNITS` entry has one owner and a test that fails when it is missing (#1202; the full table
with test names is in `docs/rules-rationale/end-to-end-wiring.md`):

1. `UNIT_DEFINITIONS` + `UNIT_DESCRIPTIONS`.
2. Renderer icon: `resolveUnitVisual().fallbackIcon`, tested for every defined unit; bespoke art is optional (`sprites.md`).
3. Completion side effects: `completeUnitProduction` (`unit-production-completion.ts`) is the **only** completion, for
   the turn path and rush-buy; its test's footprint guard fails if production writes a `GameState` key the unit's
   category has not declared.
4. Death cleanup: `removeUnits` (#1198).
5. AI usage: catalog-driven candidates (`ai-production.ts`, `strategic-roles.queries.ts`), compared against the catalog by test.
6. Tech-gated dequeue: `processCity` consults `getTrainableUnitsForCiv`.

- **A new kind of unit with companion state** (a unit that needs its own record, like the spy's) is added in one place: `completeUnitProduction` creates it, `removeUnits` scrubs it, and `categoryOf` + `FOOTPRINT` in `unit-production-completion.test.ts` gain a category with its companion contract. Until then the footprint guard fails the new unit — it cannot ship uncategorised.
- Categories are **derived from typed definition metadata** (`isSpyUnitType`, `airOperation`, `carrierDeckCapacity`, `isNavalTransportUnit`, `hasAITradeRole`, `canFoundCity`), never a hand-kept list of unit names.
- Out of scope by design: units that are not produced by a civilization's city queue (beasts, barbarians, pirates, crisis forces, rebels, village/quest rewards) and **minor-civ production**, which has no `Civilization`/tech/espionage record and its own land-only rules (`minor-civ-economy-system.ts`, `.claude/rules/balance-minor-civ-economy.md` #950).
- If the unit is terrain- or city-location-gated (for example a naval unit requiring a coastal city), both the production chooser and city processing/dequeue path must consult the same city-aware eligibility helper.
- If the unit replaces another unit, add `obsoletedByTech` to the source and an explicit `upgradesTo` target. Upgrade targets must never be inferred only from two units sharing a technology ID.

## AI content catalogs must stay generic
- New trainable units and buildings must flow into AI candidates from `TRAINABLE_UNITS`, `BUILDINGS`, and the shared eligibility helpers. Tests must compare the currently eligible catalogs to generated AI candidates so future additions fail loudly if they are skipped.
- Unit role tests must derive air, transport, spy, and other semantic classes from typed definition metadata or shared predicates. Do not maintain duplicate hardcoded test lists that silently become stale.
- National-project availability must use `getReservedNationalProjectKeys`, which includes both completed projects and projects queued in any city. The AI and player must not self-compete for `uniquePerEmpire` content.
- Legendary-wonder AI must enumerate typed wonder definitions through shared eligibility/presentation helpers, cap simultaneous investment, and preserve global uniqueness. New wonders should not require a wonder-ID branch in AI code.

## Tech unlock arrays must be wired end-to-end
- When you add a `TRAINABLE_UNIT` with `techRequired`, add its `type` to that tech's `unlocksUnits` array in `src/domain/research/tech-definitions-eras*.catalog.ts`.
- When you add a `BUILDING` with `techRequired`, add its `id` to that tech's `unlocksBuildings` array in `src/domain/research/tech-definitions-eras*.catalog.ts`.
- The completeness tests in `tests/systems/tech-unlocks-consistency.test.ts` will fail if either is omitted — treat a failing completeness test as a required fix, not a warning.
- Civ-specific unit replacements (`civTypeRequired` set) are excluded from `unlocksUnits` and from the completeness test.
- `Tech.unlocks` holds **effect text only** (`'Farms yield +1 food'`), never a bare building or unit name; names go in `unlocksUnits`/`unlocksBuildings` (enforced in `tech-unlocks-consistency.test.ts`).

## Production icons must be wired end-to-end
- When you add an entry to `BUILDINGS` in `src/domain/production/buildings.catalog.ts` or to `TRAINABLE_UNITS` in `src/domain/production/trainable-units.catalog.ts`, you MUST also add a matching entry to `PRODUCTION_ICONS` in `src/domain/production/production-labels.view.ts` (#1008).
- Icon-coverage tests in `tests/domain/cities/city.turn.test.ts` fail without it.
- Legendary wonders intentionally fall through to `PRODUCTION_ICON_FALLBACK` (`'🏗️'`); they are not required to have entries in this map until a follow-up issue adds wonder-specific icons.
