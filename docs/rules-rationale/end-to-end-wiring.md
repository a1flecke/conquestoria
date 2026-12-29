# End-to-end wiring: the long forms

Moved out of `.claude/rules/end-to-end-wiring.md` (#2005); the rule keeps the instructions. A snapshot: code and
tests are authoritative.

## Espionage informational missions (never compute without rendering)

- **Espionage informational missions** are a recurring instance of this bug class: `resolveMissionResult` in `espionage-missions.ts` computing a real `MissionResult` payload that is only ever attached to the generic `espionage:mission-succeeded` bus event — which has **no listener anywhere**. A mission "succeeding" in game logic is not the same as the player receiving the intel it claims to gather. When adding a new informational `SpyMissionType` (one whose payoff is "the player learns X," not a state-mutating disruption): (1) persist a small, bounded, snapshot-only report on the *acting* civ's own `EspionageCivState` in the `case 'mission_succeeded'` block of `espionage-turn.ts` (never on the target's), following the `signalsIntelligence`/`troopObservations`/`intelReports`/`resourceReports`/`diplomacyReports` field convention there; (2) emit a dedicated notification (or extend `espionage:intel-report-acquired`) so the player gets immediate feedback; (3) render it in `espionage-panel.ts`. See `tests/systems/espionage-system.test.ts`'s "informational mission report persistence" describe block for the regression pattern this must satisfy.

## Trainable units must be wired end-to-end (#1202): the full table

Adding a `UnitType` to `TRAINABLE_UNITS` (`src/domain/production/trainable-units.catalog.ts`) no longer means remembering six places. Each wiring is owned by a mechanism and a test that fails when it is missing (#1202):

| # | Wiring | Owner | Fails when missing |
|---|---|---|---|
| 1 | `UNIT_DEFINITIONS` + `UNIT_DESCRIPTIONS` | `unit-definitions.catalog.ts`, `unit-descriptions.catalog.ts` | per-unit catalog tests (`trade-system.test.ts`, `city.turn.test.ts`) |
| 2 | Renderer icon | `resolveUnitVisual().fallbackIcon` (`src/adapters/renderer/unit-visual-resolver.ts`) | `unit-visual-resolver.test.ts` "provides a concrete fallback icon for every defined unit type" (loops **all** `UNIT_DEFINITIONS`, a superset of the catalog). Bespoke sprite art is a separate, optional layer (`.claude/rules/sprites.md`). |
| 3 | Production-completion side effects (missionary charges, naval/air bonuses, gene therapy, barracks/wonder XP, air basing, **the spy's `state.espionage` record**) | `completeUnitProduction` (`src/systems/unit-production-completion.ts`) — the **only** completion, used by the turn path (the per-civ `city-production` step, `src/engine/turn/round-phases/per-civ/city-production.ts`) and the gold rush-buy (`economy-system.ts`); the buy path used to be a partial second copy | `unit-production-completion.test.ts`: every `TRAINABLE_UNITS` entry is produced, rosters/cargo/air-base invariants hold, its lifecycle category's companion contract holds, and a **footprint guard** fails if production writes any `GameState` key its category has not declared. `architecture-boundaries.test.ts` "#1202" pins the single owner. |
| 4 | Death cleanup | `removeUnits` (`src/domain/units/unit-removal.commands.ts`, #1198) — the only way a unit leaves `GameState`; a hand-rolled delete is a source-rule violation | `unit-production-completion.test.ts` removal matrix (one representative per lifecycle category: ordinary, settler, missionary, spy, air-based, carrier, transport, trade) plus the #1198 architecture sweep |
| 5 | AI usage | catalog-driven candidates in `src/engine/ai/ai-production.ts`, `src/domain/units/strategic-roles.queries.ts` | catalog-vs-candidate comparison tests |
| 6 | Tech-gated dequeue | `processCity` consults `getTrainableUnitsForCiv` | `processCity` tests |
