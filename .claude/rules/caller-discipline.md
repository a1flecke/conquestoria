---
paths:
  - "src/**"
---

# Caller Discipline → Structure (#1014)

A rule that says "the caller must remember X" is a **bug report against the API**: every such contract has failed
or is waiting for its next caller. Inventory: [`docs/caller-discipline-inventory.md`](../../docs/caller-discipline-inventory.md);
the evidence behind this file: `docs/rules-rationale/caller-discipline.md`.

## One enforcement mechanism per rule kind (#1981)

| Rule kind | Mechanism | Where |
|---|---|---|
| Import direction / cycle / only-imported-by | `dependency-cruiser` + `MODULE_RULES` | `architecture/module-rules.mjs` (`dev.sh architecture`) |
| Named import seam | Declarative `ARCHITECTURE_RULES` | `tests/application/architecture/rules.ts` |
| Call / AST / syntax shape | ESLint source lint | `scripts/lint/*.mjs` (`dev.sh lint-src`, `tests/hooks/source-lint-rules.mjs`) |
| Data / catalog / barrel completeness | Vitest | `tests/application/architecture-boundaries.test.ts` |
| Cross-file workflow gates | Verification impact map | `scripts/data/verification-impact.json` (`dev.sh verify-impact`) |

`scripts/check-src-rule-violations.sh` delegates directly to `yarn lint:src`; never add bash grep rules or new `readFileSync(...src...)` regex probes.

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
| **Same-representation values in different roles** | Required-field options object, or a one-constructor brand (below) | `ActorPerception<K>` (#2299) |
| **A note about a fact** | Leave it; say why it is safe | — |

Do not convert a contract whose enforcement would cost more than the bug it prevents, and say so
in the inventory rather than leaving it unclassified.

## Import-direction constraints are declarative (#1241)

Import-direction, cycle, `only-imported-by`, and leaf constraints belong in `MODULE_RULES` (`architecture/module-rules.mjs`, enforced by `./scripts/dev.sh architecture`, #2056; `module-rules.test.ts` proves every rule bites; to change an allowance see `architecture-layers.md` → Guard). Named-binding seams (`import-seam`) belong in `tests/application/architecture/rules.ts`; barrel/export-surface checks stay in `architecture-boundaries.test.ts`.
`src/` has **no runtime import cycle** (`no-runtime-cycles` in `.dependency-cruiser.mjs`; `runtimeCycles` empty in `docs/maintainability-audit-baseline.json`). Run `./scripts/run-with-mise.sh yarn architecture:scc` to inspect cycles (cheapest fixes in `docs/rules-rationale/caller-discipline.md`).

## Ambiguous primitives (#1022)

Name roles of same-representation values only when misuse is plausible ([`docs/type-safety-inventory.md`](../../docs/type-safety-inventory.md)):
- Adjacent same-typed arguments → **required**-field options object (`getEspionageModifierBreakdown(state, { actingCivId, targetCivId, targetCityId })`).
- Single-source capability → one-constructor brand (`BarbarianCampView` via `perceiveLocally`).
- **Do not brand** when casts outnumber mistakes (`UnitId`, `HexKey`, `TurnNumber`) or a canonical query covers it (`getCivilizationLiveness`, `classifyOwner`, `WorldAge`/`CivilizationEra`).
- Compile-time only (no runtime/save change); ship a `@ts-expect-error` negative fixture per change.

## Rules

- **Write the mechanism into the rules text:** name what enforces a discipline and the test that pins it, or link the
  open issue if nothing does yet.
- **A new source rule extends** the ESLint configuration or a rule in `scripts/lint/`. Include a failing syntax fixture,
  permitted syntax, and any sanctioned owner paths in `tests/hooks/source-lint-rules.mjs`.
- **A unit is removed by one function, not by `delete`:** `removeUnits` / `removeUnitsFromSlice` (`unit-removal.commands.ts`, #1198) owns rosters, cargo, manifests, air wings, spy records, and trade routes (`reason` varies only for `consumed` and route-ended). Does not reconcile civ liveness or touch `generalHistory`; hand-rolled removal is blocked by source lint and `architecture-boundaries.test.ts` "#1198".
- **A combat executor applies a fight through `applyCombatOutcomeToState`** (#1200). Kill consequences (unit removal, captured caravan route, camp payout for major killers, beast slay, `lastCombatTurnByLandmass`) belong inside it; presentation belongs to the executor. `bus` = real execution; no `bus` = silent AI lookahead. Executors are pinned in `architecture-boundaries.test.ts` "#1200". Occupying an empty camp is a move, not a fight.

## What is enforced, and where

Pinning tests and the mutations they catch: the full table in `docs/rules-rationale/caller-discipline.md`.

- **Settlement before peace:** `withSettlementSigned` owns the order.
- **Kill consequences** (camp, capture commitments, combat record, beast slay): inside `applyCombatOutcomeToState`.
- **Upgrade gold:** `applyUnitUpgradeToState`; `applyUpgrade` is private.
- **Strategic strike:** `resolveStrategicStrike` has one caller (source rule + architecture pin).
- **Single-side vassalage mutators:** importable only by `diplomacy-vassalage.ts`.
- **Unit removal:** `removeUnits` only; disband = `removePlayerUnitFromState` (removal + liveness), previewed by its dialog.
- **City destruction (#2405):** Use `removeDestroyedCity` for razing and siege. `city-siege-system.test.ts` checks
  network load release. `crisis-outbreak.test.ts` and `event-chain-lifecycle.test.ts` check immediate target cleanup.
- **Unit completion:** `completeUnitProduction` is the only completion, for the turn path and rush-buy (pin "#1202").
- **City siege / bombardment / air strike on any city:** `resolveCitySiegeOwner(state, ownerId)` returns the major civ
  or `MINOR_CIV_SIEGE_OWNER`; never `state.civilizations[city.owner]` alone, never an `as never` stand-in (#1830).
- **`resolveCombat()`:** every `src/` call passes the 7th `state` argument (AST check, pin "#1830").
- **Owner change:** `withNewOwner` is the only writer of `unit.owner`, so the new owner's movement bonus applies; a unit
  that changes owner in place is settled with `isUnitStranded` / `settleStrandedUnits` (#1698); every caller is listed.
- **Units conjured onto the map:** `spawn-placement.queries.ts`; every `createUnit` caller is listed with its reason.
- **Solo End Turn and the hot-seat handoff** are model-checked (`input-reliability.md`): a new fallible step in
  `performEndTurn` is a new `Decision` in the model.
- **Handoff teardown:** `turn-flow-veil-teardown.test.ts` checks the real panel registry; a new panel id must be
  registered, removed by `closePanelsForHandoff`, or justified in `SAFE_ACROSS_HANDOFF`. Register it rather than exempt it.
- **Viewer safety:** a presentation registrar shows a seat only what that seat has earned. Prove it with a projection of
  everything the viewer can perceive (`expectViewerSafety` / `expectHotSeatDifferential`), not a hand-picked
  `not.toHaveBeenCalled()`; the `*-viewer-safety.test.ts` files are the pattern for a new presentation surface.
- **Publication after a state write:** `commit`/`batch`, no silent write (`session-publication.md`).
