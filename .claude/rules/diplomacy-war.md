---
paths:
  - "src/domain/diplomacy/*.ts"
  - "src/domain/minor-civs/minor-civ-actions.commands.ts"
  - "src/domain/minor-civs/minor-civ-coalition.queries.ts"
  - "src/kernel/owner-kind.ts"
  - "src/engine/persistence/migrations/steps/bilateral-war.ts"
  - "tests/systems/bilateral-war-invariant.test.ts"
  - "tests/systems/vassal*.test.ts"
  - "tests/systems/diplomacy-vassalage.test.ts"
  - "tests/systems/war-weariness-major-civ-only.test.ts"
  - "tests/integration/vassalage-lifecycle.test.ts"
---

# War and Peace Rules

Split out of `game-systems.md` (#2005): bilateral major war, vassal war and peace, and minor-civ ids in `atWarWith`. Why: `docs/rules-rationale/game-systems.md` → "Bilateral Diplomacy".

## Major-war state is bilateral by construction (#995)
- Major↔major war and peace go only through `declareMajorWar(state, a, b)` / `makeMajorPeace(state, a, b)`
  (`diplomacy-war.ts`, re-exported by the `diplomacy-system.ts` barrel), which return `CommandOutcome<GameState>`. They write both `atWarWith` arrays and dedupe.
  The single-side `declareWar()` / `makePeace()` are module-internal: the source rule blocks a new caller outside
  `diplomacy-war.ts`, and `architecture-boundaries.test.ts` pins the barrel's import list. The minor-civ war paths
  (`minor-civ-actions.ts`, `minor-civ-coalition-system.ts`) are the only sanctioned external callers.
- Call `assertBilateralWar(state)` (`src/engine/state-invariants/entity-invariants.ts`, re-exported by `tests/helpers/save-state-invariants.ts`) at the end of any test that drives
  diplomacy transitions.
- `normalizeBilateralWar` (`CORRUPTION_REPAIRS`, `src/engine/persistence/migrations/steps/bilateral-war.ts`) repairs malformed
  saves and must stay a no-op on any save the game wrote.

## An overlord controls its vassals' war *and* peace (#1054)
- Every path that ends a war on an overlord's behalf frees that overlord's vassals from the same war in the same
  transition. `getActiveVassalIds(state, overlordId)` (`diplomacy-vassal-rules.ts`) is the one definition of whom a
  peace speaks for; vassalage is depth 1, never recursive.
- Joining: `applyVassalageWarConsequences` drags each vassal into the overlord's wars, building the bloc × bloc cross
  product. Major peace: `makeMajorPeace` clears `warBlocMembers(a) × warBlocMembers(b)`, not just the principal pair.
  Minor peace: `setMinorCivWarState(..., atWar: false)` frees the major's vassals from that city-state war.
- Reconciliation is scoped to the peace pair: a vassal's war with a third party stays. Each freed vassal gets
  `diplomacy:vassal-auto-peace` through `routeVassalAutoPeace` (never resolves a discovery-gated name).
- A released ex-vassal (`vassalage.overlord === null`) keeps its inherited wars; that is pinned, not a bug.
- The exit runs on the peace transition, not as a per-turn sweep, and needs no save-shape change.

## `atWarWith` also carries minor-civ war ids
- A major civ's `diplomacy.atWarWith` also holds city-state (`mc-…`) war ids, never barbarians, pirates or rebels.
  Anything that means "how many major wars / empires" (war weariness, guidance copy, hot-seat enemy list, AI war-count
  scoring) reads `majorCivWarOpponentIds(atWarWith)` (`src/kernel/owner-kind.ts`), never `atWarWith.length` (#1041). A
  specific `atWarWith.includes(id)` check is fine.
