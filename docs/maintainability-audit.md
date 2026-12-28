# Maintainability audit (#1013)

This is the narrative companion to the measured report (`./scripts/dev.sh maintainability-report`). It answers the
question issue #1013 asks — *which production modules carry excessive
responsibility or drift across boundaries, and what evidence says so*. The source
size ceiling is checked separately from this responsibility ranking. **No production module is refactored here**;
the deliverable is the measurement, the structural guard, and focused follow-up
issues.

## How to reproduce

| Artifact | Produced by | Checked in |
|---|---|---|
| Measured report (ranking, line counts, fan-in, cycles) | `./scripts/dev.sh maintainability-report` → `.verification/maintainability-audit-report.md` | **no** (#2004): its numbers change with most edits, so a committed copy was stale by the next PR. Run it when you need the numbers. |
| `docs/maintainability-audit-baseline.json` | `./scripts/dev.sh maintainability-baseline` | yes (the drift baseline) |
| Drift check | `./scripts/dev.sh maintainability-check` | run by `tests/application/architecture-boundaries.test.ts` ("#1013") |

Use the fixed `dev.sh` tasks (no arguments): `run-with-mise.sh node <file>` is deliberately not pre-approved.
`maintainability-baseline` rewrites the checked-in baseline, so review the diff before committing.

The script is dependency-free and deterministic (all traversal and reporting is
sorted; the guard test runs `--json` twice and asserts byte-identical output).

This document holds no measured numbers: anything quoted here would drift. For the current ranking, cycles and
cross-layer edges, run the report.

## Responsibility scoring

Raw size says little: a cohesive data catalog can be long and harmless, and the script treats `src/core/types.ts`
separately (a shared type module is legitimately large). Modules are scored on:

1. **responsibility** — assessed by reading; the report's export categories are a
   name-prefix *screening* heuristic (with an `other` bucket for unmatched names),
   not a verdict.
2. **export density** — exports per 100 lines: how little encapsulation remains.
3. **fan-in × surface** — the report ranks by `export density × direct runtime
   fan-in`: a widely imported module with a large public surface forces unrelated
   consumers to depend on each other. A cohesive data catalog has near-zero
   density and is not penalized for its size (`unit-definitions.catalog.ts`: very high
   fan-in, almost no exports).

## What the first audit found, and where it stands

The #1013 audit's top findings and their outcome (the measured tables it was based on are in git history):

- `src/systems/trade-system.ts` and `src/systems/faction-system.ts` mixed definitions, queries, commands and turn
  processing; both were decomposed (#1249, #1246).
- `src/adapters/ui/notification-routing.ts` was a presentation dispatcher with dozens of unrelated entry points; it was split
  into domain routers under `src/application/notification-routes/` (#1250).
- `src/core/turn-manager.ts` became a reduce over `ROUND_PHASES`, one module per phase (#1239, #1240).
- Large but well-encapsulated modules (few exports, one importer: `city-panel.ts`,
  `selected-unit-info.ts`) were judged a cohesion question, not an API-surface one. Their growth is a size question,
  gated by the file-size ratchet and the source-size ceiling.

`src/core/types.ts` is reported separately so it cannot distort the ranking. Generated map data is JSON
(`src/domain/world/geo-data/`, #1456), so it is not a module at all; the audit analyses every `.ts` under `src/`.

## Circular dependencies

`src/` has **no runtime import cycle**: the 35-module `src/systems` component the first audit found was broken in #1248,
and the `src-has-no-runtime-import-cycles` rule plus an empty `runtimeCycles` baseline keep it that way. Type-only
(all-edge) cycles remain and are listed by the report; they exist only through type imports and are lower risk.

## Duplicate domain queries

Two modules answering the same question differently is the highest-value find
(it is the precursor to the alternate-executor bug class). Current state:

| Question | Canonical owner | Duplicate / residual | Status |
|---|---|---|---|
| Civilization liveness | `getCivilizationLiveness` (`src/domain/civs/civilization-liveness.queries.ts`) | none found (re-checked for #2004; the earlier roster-length reads in `pirate-system.ts` and `basic-ai.ts` are gone) | **Healthy.** The #1019 source rule blocks new roster-length liveness outside sanctioned files. |
| Owned cities / units | `getOwnedCities`/`getOwnedCityCount`, `getOwnedUnits`/`getOwnedUnitCount` (`city-ownership.queries.ts`, `unit-ownership.queries.ts`) | none found outside the #1019/#1020-sanctioned files | **Healthy.** Adoption is broad (AI, systems, UI, core). |
| Civilization era vs world age | `resolveCivilizationEra` (tech-derived) vs `worldAgeFromNumber(state.era)` | `ProductionCostContext.era` was the historical divergence | **Closed.** `ProductionCostContext.era` is branded `CivilizationEra` and `buildProductionCostContext` can only pass `resolveCivilizationEra` (#984/#1016/#1017). Re-verify `legendary-wonder-presentation.ts`, which reads `state.era` for a display threshold. |
| Viewer safety | `getVisibility`/`isVisible` (`src/domain/visibility/visibility-map.queries.ts`) | none found in the files the first audit listed (re-checked for #2004) | **Closed** (#1247). Writes in `fog-of-war.ts`/`espionage-turn.ts` are canonical. |
| Session publication | `GameSession.commit/update/batch` + `bootstrap` subscription | closed in #1199 | **Closed.** Enforced by `architecture-boundaries.test.ts` and `check-src-rule-violations.sh`. |
| Notification audience | `getNotificationTargetsForEvent` (`notification-routes/notification-audience.ts`, was `notification-routing.ts`) | none | **Single owner.** |
| Roster / index authority | `city-ownership.queries.ts`, `unit-ownership.queries.ts` | rule-gated | **Healthy.** |

## Structural guard

`tests/application/architecture-boundaries.test.ts` ("#1013") spawns
`scripts/maintainability-audit.mjs --check` and fails when the runtime-cycle,
all-edge-cycle, or cross-layer-edge sets differ from
`docs/maintainability-audit-baseline.json`. It also proves `--json` is
deterministic and that the check bites (a synthetic empty baseline is rejected).
This is the "at least one automated check" the issue requires. It deliberately
also checks the source-size ceiling, but does not gate on export density. The broader declarative
import-graph rule layer is #1241; this is the immediate, minimal guard for this
audit.

## Follow-up issues

Filed from this audit (no production refactoring here):

- #1250 — decompose `src/adapters/ui/notification-routing.ts` (done: `src/application/notification-routes/` — `notification-sink` and `notification-audience` leaves under eight domain routers; `notification-routing.ts` deleted).
- #1248 — break the `src/systems` runtime import cycle (done: 35 → 0 modules in 5 PRs; `src/` has no runtime import cycle, pinned by the `src-has-no-runtime-import-cycles` rule and an empty `runtimeCycles` baseline).
- #1246 — decompose `src/systems/faction-system.ts` (done: `faction-unrest-model` / `-federalism` / `-relief` / `-pressure` / `-commands`; `faction-system.ts` is now the turn orchestration only).
- #1249 — decompose `src/systems/trade-system.ts` (done: `marketplace-system` / `trade-route-economy` / `trade-route-lifecycle` / `trade-caravan-system`; catalog lookups moved into `resource-definitions`; `trade-system.ts` deleted).
- #1247 — route viewer-scoped tile reads through `getVisibility`/`isVisible` (done).

## Non-goals

- No module is split in this change.
- Export density is informational. The 2,000-line source-size ceiling and its shrink-only exceptions are a merge gate;
  the separate 1,000-line ratchet (#1978, `scripts/file-size-ratchet.mjs`) flags growth for review. Refreshing its
  baseline does not relax the ceiling. Both size checks measure size, not responsibility.
- The ceiling covers authored `.ts` and `.tsx` files under `src/`. When introducing the ceiling, CI requires the
  PR to leave `src/` unchanged from its base so the first exceptions reflect already merged code. Later PRs
  can only tighten or remove those exceptions.
- `src/core/types.ts` is reported separately; generated map data is JSON and is outside the TypeScript audit.

## Core type compatibility barrel (#1361)

`src/core/types.ts` is a temporary compatibility barrel. The audit reports its **type-inclusive fan-in** (`fanInAll`) next to runtime fan-in, because almost all of its coupling is type-only. `node scripts/maintainability-audit.mjs --core-types` prints `lines`, `localDeclarations` (definitions physically declared there — `export … from` re-exports do not count), `exports`, `runtimeFanIn`, `allEdgeFanIn`, `productionImporters` and the cycles containing it.

`docs/core-types-barrel-ratchet.json` holds shrink-only maxima (`maxLocalDeclarations`, `maxProductionImporters`). `--check` fails on growth. After an extraction PR, tighten the maxima to the new measured values (a test fails if they are left loose). The separate source-size ceiling also applies.

Bounded-context leaves live in `src/core/types/` (`ai`, plus primitive support leaves `hex` and `resources`). A leaf owns its definitions; `core/types.ts` only re-exports them. `tests/core/type-leaf-ownership.test.ts` rejects a production import of a moved symbol through the barrel — add a leaf name to `GUARDED_TYPE_LEAVES` when you extract one. Leaves import only other leaves (type-only), never the barrel, so no type cycle is introduced.
