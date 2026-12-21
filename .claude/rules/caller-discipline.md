---
paths:
  - "src/**"
---

# Caller Discipline → Structure (#1014)

A rule that says "the caller must remember X" is a **bug report against the API**: every such contract has failed
or is waiting for its next caller. Inventory: [`docs/caller-discipline-inventory.md`](../../docs/caller-discipline-inventory.md);
the evidence behind this file: `docs/rules-rationale/caller-discipline.md`.

## One enforcement mechanism per rule kind (#1981)

When adding a structural guard, use the single canonical mechanism for that rule kind rather than adding another
`readFileSync(...src...)` regex probe to `tests/app/architecture-boundaries.test.ts`:

| Rule kind | Canonical mechanism | Location |
|---|---|---|
| **Import direction / cycle / only-imported-by** | `dependency-cruiser` + `MODULE_RULES` | `architecture/module-rules.mjs` (`./scripts/dev.sh architecture`) |
| **Named import seam** ("A takes only binding X from B") | Declarative `ARCHITECTURE_RULES` (`import-seam`) | `tests/app/architecture/rules.ts` |
| **Call / AST / syntax shape** | Type-aware ESLint source lint | `scripts/lint/*.mjs` (`./scripts/dev.sh lint-src`, fixtures in `tests/hooks/source-lint-rules.mjs`) |
| **Data, catalog, or barrel completeness** | Vitest | `tests/app/architecture-boundaries.test.ts` (and mirrored catalog tests) |
| **Cross-file workflow / verification gates** | Verification impact map | `scripts/data/verification-impact.json` (`./scripts/dev.sh verify-impact`) |

`scripts/check-src-rule-violations.sh` is a thin CLI wrapper delegating directly to `yarn lint:src`; do not add bash
grep rules there.

## Decision procedure for a new contract

Before writing "callers must…" anywhere, build the strongest row that fits:

| If the contract is… | Build | Example |
|---|---|---|
| **An ordering** ("A before B") | One function that does A then runs B as a callback; stop exporting A | `withSettlementSigned` |
| **A paired cost/consequence** ("also deduct X") | One command that validates, applies and pays; the unpaid primitive is private | `applyUnitUpgradeToState` |
| **A consequence every executor shares** | Move it into the function every path funnels through; return a payload | beast slay in `applyCombatOutcomeToState` |
| **A single legal entry point** | A source lint rule with violation and owner fixtures **and** an `only-imported-by` rule in `architecture/module-rules.mjs` | `resolveStrategicStrike`; the low-level unit movers |
| **Two parts of state that must agree** | A `SAVE_STATE_INVARIANTS` assert with an earned-control test per violation, wired into the AI-playability fixture | `cargo-reciprocity`, `bilateral-war` |
| **A table the AI/UI must consult** | A data table read generically, plus a completeness test | `UNREST_RELIEF_SOURCES` |
| **Same-representation values in different roles** | Required-field options object, or a one-constructor brand (below) | `SensedUnits` (#1022) |
| **A note about a fact** | Leave it; say why it is safe | — |

Do not convert a contract whose enforcement would cost more than the bug it prevents, and say so
in the inventory rather than leaving it unclassified.

## Import-direction constraints are declarative (#1241)

"A must not import B", "this group has no cycle", "only these modules import X" and "this leaf imports only these"
are **rule entries, not regex tests**: add one to `MODULE_RULES` in `architecture/module-rules.mjs` (compiled by
`module-rule-compiler.mjs`; enforced by `./scripts/dev.sh architecture` and the guard, #2056). Each has a kebab-case `id`
and a `why`, and counts type-only imports. A pattern matching no file, an importer importing nothing and an unused
allowance **fail**; `module-rules.test.ts` proves every rule bites. "A takes exactly this binding from B" stays in
`tests/app/architecture/rules.ts` (`import-seam`). Barrel/export-surface checks stay in `architecture-boundaries.test.ts`.

- `src/` has **no runtime import cycle** (`no-runtime-cycles` in `.dependency-cruiser.mjs`; `runtimeCycles` is empty in
  `docs/maintainability-audit-baseline.json`). Never regenerate the baseline to admit one.
  `./scripts/run-with-mise.sh yarn architecture:scc` prints each cycle and the edges whose removal dissolves it;
  the cheapest fixes, in order, are in `docs/rules-rationale/caller-discipline.md`.

## Ambiguous primitives (#1022)

Name the roles of same-representation values only when misuse is plausible (ranked audit and "leave as-is" list:
[`docs/type-safety-inventory.md`](../../docs/type-safety-inventory.md)):

- Adjacent same-typed arguments that compile when swapped → a **required**-field options object
  (`getEspionageModifierBreakdown(state, { actingCivId, targetCivId, targetCityId })`). Optional fields are *less* safe
  than positional parameters.
- A capability that must come from one place → a brand built by one constructor (`SensedUnits` via `campSensedUnits`).
- **Do not brand** when the casts would outnumber the mistakes (`UnitId`, `HexKey`, `TurnNumber`) or a canonical query
  already covers the concept (`getCivilizationLiveness`, `classifyOwner`, `WorldAge`/`CivilizationEra`).
- Compile-time only: no runtime, save-format or migration change. Ship a `@ts-expect-error` negative fixture per change.

## Rules

- **Write the mechanism into the rules text:** name what enforces a discipline and the test that pins it, or link the
  open issue if nothing does yet.
- **A new source rule extends** the ESLint configuration or a rule in `scripts/lint/`. Include a failing syntax fixture,
  permitted syntax, and any sanctioned owner paths in `tests/hooks/source-lint-rules.mjs`.
- **A unit is removed by one function, not by `delete`:** `removeUnits` / `removeUnitsFromSlice`
  (`unit-removal-system.ts`, #1198) owns the cascade: rosters, cargo, manifests, air wings, spy records and trade routes.
  Pick a `reason`; only `consumed` (keeps a spy's record) and the route-ended reason vary by it. It does **not** reconcile
  civilization liveness (the orchestrator does) or touch `generalHistory`. A hand-rolled removal from `units` is blocked
  by the source rule and swept by `architecture-boundaries.test.ts` "#1198".
- **A combat executor applies a fight through `applyCombatOutcomeToState`** (#1200). *Consequences of the kill* belong
  inside it: the unit removal, a captured caravan's route, the camp under a defeated unit (only a major killer is paid),
  the beast slay, and `lastCombatTurnByLandmass` for every major civ in the fight. *Presentation* (toasts, advisor,
  animation, `combat:*` events, quest emission, city-assault follow-ups) is the executor's, driven from the payload. A
  `bus` means a real execution; no bus (AI lookahead) stays silent. Executors are pinned in
  `architecture-boundaries.test.ts` "#1200" and may not call `recordCombatForCiv`/`removeRouteForUnit` themselves.
  Occupying an *empty* camp is a move, not a fight result.

## What is enforced, and where

Pinning tests and the mutations they catch: the full table in `docs/rules-rationale/caller-discipline.md`.

- **Settlement before peace:** `withSettlementSigned` owns the order.
- **Kill consequences** (camp, capture commitments, combat record, beast slay): inside `applyCombatOutcomeToState`.
- **Upgrade gold:** `applyUnitUpgradeToState`; `applyUpgrade` is private.
- **Strategic strike:** `resolveStrategicStrike` has one caller (source rule + architecture pin).
- **Single-side vassalage mutators:** importable only by `diplomacy-vassalage.ts`.
- **Unit removal:** `removeUnits` only; disband = `removePlayerUnitFromState` (removal + liveness), previewed by its dialog.
- **Unit completion:** `completeUnitProduction` is the only completion, for the turn path and rush-buy (pin "#1202").
- **City siege / bombardment / air strike on any city:** `resolveCitySiegeOwner(state, ownerId)` returns the major civ
  or `MINOR_CIV_SIEGE_OWNER`; never `state.civilizations[city.owner]` alone, never an `as never` stand-in (#1830).
- **`resolveCombat()`:** every `src/` call passes the 7th `state` argument (AST check, pin "#1830").
- **Owner change:** `withNewOwner` is the only writer of `unit.owner`, so the new owner's movement bonus applies; a unit
  that changes owner in place is settled with `isUnitStranded` / `settleStrandedUnits` (#1698); every caller is listed.
- **Units conjured onto the map:** `unit-spawn-placement.ts`; every `createUnit` caller is listed with its reason.
- **Solo End Turn and the hot-seat handoff** are model-checked (`input-reliability.md`): a new fallible step in
  `performEndTurn` is a new `Decision` in the model.
- **Handoff teardown:** `turn-flow-veil-teardown.test.ts` checks the real panel registry; a new panel id must be
  registered, removed by `closePanelsForHandoff`, or justified in `SAFE_ACROSS_HANDOFF`. Register it rather than exempt it.
- **Viewer safety:** a presentation registrar shows a seat only what that seat has earned. Prove it with a projection of
  everything the viewer can perceive (`expectViewerSafety` / `expectHotSeatDifferential`), not a hand-picked
  `not.toHaveBeenCalled()`; the `*-viewer-safety.test.ts` files are the pattern for a new presentation surface.
- **Publication after a state write:** `commit`/`batch`, no silent write (`session-publication.md`).
