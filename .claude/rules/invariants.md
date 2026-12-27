---
paths:
  - "src/kernel/**"
  - "src/domain/**"
  - "src/systems/**"
  - "src/core/**"
  - "src/engine/**"
  - "src/engine/ai/**"
  - "src/adapters/storage/**"
---
# Cross-System `GameState` Invariants (#1003)

A relational invariant is something `GameState` must hold about itself (an owner field agrees with a roster, a
two-sided record has both sides, a reference names something live). Balance and content rules are out of scope: each
has its own tests. The #1003 audit's area-by-area catalog is a snapshot in `docs/rules-rationale/invariants.md`; the
code below is authoritative.

## The three mechanisms

1. **`SAVE_STATE_INVARIANTS`** (`src/engine/state-invariants/`, #1995): a flat array of named `(state) => void`
   asserts; `GAME_STATE_INVARIANTS` adds the content checks. The array is the list; do not restate it in prose. They
   run in three places:
   - **Development, Vitest and e2e:** `runCompletedRound` fails a round whose result breaks one
     (`assertStateInvariantsInDevelopment`, `import.meta.env.DEV`). A test fixture must therefore be a reachable state:
     when it removes a record (a city-state, a roster), it removes what that record names too.
   - **Every autosave** (production's only check): after the save commits, `recordAutosaveInvariantViolations`
     (`save-manager.ts`) appends to a device-local IndexedDB journal (`diagnostics:invariants`, last 20). An entry
     holds invariant names, counts, the turn and the time only, never problem text, ids or names. It never blocks or
     fails the save. `save-manager.ts` never reads `import.meta`: Node-side e2e specs load it. Players read, copy
     and clear it in the pause menu's Save Health section (`invariant-journal-section.ts`); the reader
     (`readInvariantJournal`) passes on only those four fields.
   - **Tests:** the save-compat matrix and every AI-playability round (`tests/helpers/save-state-invariants.ts`
     re-exports them and adds the save/load round trip).
   The oracle is a scan: no route search and no whole-state clone (`algorithmic-budgets.test.ts` GUARD 8).
2. **`ELIMINATED_CIV_AREAS`** (`src/engine/state-invariants/eliminated-civ-areas.ts`): `Record<keyof GameState, …>`, so a new
   `GameState` field is a type error until classified `teardown` / `historical` / `structural` with a `why`. It answers
   one question: does an eliminated civ leave a live trace here (`civ-elimination.md`).
3. **Source rules** (`scripts/check-src-rule-violations.sh`, mirrored by `.claude/hooks/check-src-edit.sh`): structural
   bans on a known-bad call shape (single-side war/peace/treaty writers, hand-rolled unit removal, low-level unit movers,
   `setStateWithoutRefresh`, direct state mutation in turn processing, …).

Save normalization is a fourth, load-time catalog: each `UNCONDITIONAL_PASSES` entry
(`src/engine/persistence/migrations/pipeline.ts`) states the shape it repairs, and `docs/save-compatibility.md` is generated from it.

## Rules

- **Two parts of state that must agree get a named `SAVE_STATE_INVARIANTS` assert**, with an earned-control test per
  violation it reports (a fixture that breaks exactly that relationship and fails). A load-time repair alone is not
  enforcement: back a `normalize*` repair with a live-state assert (as `vassalage-reciprocity` backs `normalizeVassalage`).
- **A new `GameState` field is classified in `ELIMINATED_CIV_AREAS`** (the compiler forces it); a field that keys by
  civ or city is `teardown` unless it is a permanent chronicle.
- **Check living civs too.** A reference that can dangle when a unit dies or changes owner (prize-crew capture) is
  asserted for every living civ, not only on elimination (`opponent-ai-portfolio-integrity`, `marketplace-references`).
- **A table every new entry must extend** is compile-enforced with `satisfies Record<keyof X, …>` and everything derived
  from it (`ID_COUNTER_SPECS` in `src/kernel/id-counters.ts` drives `emptyIdCounters`, `scanIdCounters` and
  `normalizeIdCounters`).
- **A bug class that is a call shape** (one side of a two-sided write, a bypass of the single executor) gets a source
  rule plus an importer pin; see the decision table in `caller-discipline.md`.
- **Viewer information safety** is a differential, not an invariant on `GameState`: `tests/helpers/viewer-safety.ts`
  (`ui-panels.md`).
- AI determinism (same seed and state ⇒ same trace and state, across save/reload) is pinned by
  `tests/app/simulation-determinism.test.ts` and `determinism-guard.test.ts` (`game-systems.md`).
