# Movement actions: the long forms

Moved out of `.claude/rules/movement-actions.md` (#2005); the rules keep the instructions. A snapshot: code and tests
are authoritative.

## (full) The one resolver, the one executor

Ordinary unit movement has exactly one legality+cost check and one executor, both in
`src/systems/unit-movement-system.ts`:

| Step | Function | Contract |
|---|---|---|
| Resolve | `resolveUnitMoveIntent(state, unitId, to, options)` | Returns `MoveResolution`: either `{ ok: true, command: ValidatedUnitMove }` or a typed rejection `{ ok: false, reason, message, … }` carrying player-facing copy. Wraps `validateUnitMove` (kept internal/back-compat). |
| Execute | `executeValidatedUnitMove(state, command)` | Accepts **only** a `ValidatedUnitMove`. `validatedUnitMoveBrand` is an un-nameable `unique symbol`, so no other module can construct that shape — the bypass is a compile error, not a review comment. |
| Convenience | `executeUnitMove(state, unitId, to, options)` | `resolveUnitMoveIntent` → `executeValidatedUnitMove`. The ~20 existing call sites use this and are unchanged. |

**Previews, AI and executors all consult `resolveUnitMoveIntent`** (directly, or via
`executeUnitMove`). Nothing recomputes movement legality or movement-point cost on its own.
The movement-range BFS (`getMovementRangeDetails`) is a performance-motivated precomputation
**derived from the same primitives** (`getMovementStepCost`, `getBlockingMapEntityAt`) — never
a parallel reimplementation; a regression test pins that its reachable set agrees with the
resolver.

**Routes and zones of control.** The range counts zones, so it offers a tile when some way to it is open; `findPath`
does not, so among equally short routes it could pick one through a visible enemy's zone, and the unit stopped a step
short with its turn spent. When a zone the owner can see covers an intermediate tile of the plain route, the resolver
now searches once more with those zone tiles in `blockedHexKeys` and `maxCost` set to the movement points left. If
nothing arrives, the unit walks the plain route and is stopped, as before. A route with no such zone is never searched
again, so it stays byte-identical. The planned route depends only on what the owner can see: an unseen zone stops the
unit on the way, and an unseen unit on the chosen route refuses the move (`occupied`) rather than sending it another
way. A player's unit is led round over explored tiles only, because a longer route into the unexplored is refused.
World actors have no visibility map and keep the plain route.

**Where these live (#1010 / #1025):** the movement subsystem is decomposed into
`unit-movement-cost.ts` (the step-cost model — pure map+mover, never reads `GameState`),
`unit-movement-legality.ts` (the single source of truth for map-entity blockers —
`getBlockingMapEntityAt` / `getBlockingMapEntityKeys` / `BLOCKING_MAP_ENTITY_MESSAGES`),
`unit-pathfinding.ts` (cost-aware A* — imports cost only; its open set is a deterministic
`BinaryHeap` from `src/systems/binary-heap.ts` — a lazy-deletion A* min-heap keyed
`(f asc, g desc, hexKey asc)`; route output is byte-identical to the pre-#1042-MR5 linear
scan, pinned by `referenceFindPath` in `tests/systems/unit-pathfinding-cost.test.ts`),
`unit-movement-validation.ts`
(the omniscient `validateUnitMove` / `resolveUnitMoveIntent` — extracted from
`unit-movement-system.ts` in #1025 MR4 so the explainer can derive from it without a cycle;
`unit-movement-system.ts` re-exports the API), `unit-movement-queries.ts`
(read-only derived answers: `getMovementRange*`), and `unit-movement-explainer.ts`
(`getMovementBlockerReason` — see below). `unit-system.ts` is a deprecated shrink-only facade (#1010) that no module imports; unit lifecycle, healing, order-state and player-facing copy have their own modules (`unit-lifecycle`, `unit-healing`, `unit-order-state`, and the copy in `domain/roster`), and the low-level position movers live in the guarded `unit-low-level-move.ts`. Layering is guarded by
`tests/application/architecture-boundaries.test.ts`: pathfinding→cost,
validation→cost+legality+pathfinding, explainer→validation, legality→nothing in the subsystem,
no cycles.

`getMovementBlockerReason` (`unit-movement-explainer.ts`) is the **viewer-scoped projection** of
the resolver, not a second legality implementation (#1025 MR4). It resolves through
`resolveUnitMoveIntent`; when that refuses (or would stop the unit short on Zone of Control) it
hands off to exactly one redaction rule, `presentMovementRejectionForViewer` (path-aware since
#1002):

1. destination unexplored → "Too far away to spot.";
2. otherwise **re-run the same canonical resolver** over `projectMovementKnowledgeForViewer`
   (the owner's knowledge: foreign units only on currently *visible* tiles and not concealed;
   cities / camps / pirate enclaves only on *explored* tiles, i.e. remembered structures stay;
   terrain untouched) and explain only from that answer — a still-refused move gets its
   viewer-knowable reason, a ZoC stop the viewer can see gets the ZoC copy, anything else is
   `hidden-obstacle`: "Something out of sight is in the way."

The viewer is always `unit.owner`, read from that civ's own visibility (no caller-supplied
visibility option; a civ with no visibility map knows nothing). Validation is deliberately
omniscient; the explanation is deliberately viewer-scoped. **Never surface a resolver
rejection's `message` to a player** — the tap explainer and the executor-failure toast
(`executeAnimatedUnitMove` → `explainMovementFailureForViewer`) both go through the rule above,
and `tests/helpers/viewer-safety-boundaries.ts` (`raw-movement-resolver`) rejects a new
player-facing import of `resolveUnitMoveIntent` / `validateUnitMove`. The knowledge projection is
**explanation-only** — never feed it to legality, the executor or the AI.

Documented residue (legality necessarily reveals *that* a move is refused; never *what/where*):
the movement-range highlight is canonical legality and reflects hidden blockers (hiding legal
moves or offering illegal ones is worse, #998); `unreachable` answers terrain connectivity,
which the knowledge projection leaves untouched. Parity is pinned by
`tests/systems/unit-movement-resolver-parity.test.ts`; the viewer rule by the differential
cases in `tests/systems/unit-movement-explainer.test.ts`.

The explainer lives in its own module (**not** re-exported through the `unit-system` facade):
`unit-movement-validation` → `unit-occupancy` → `air-operations-system` → the `unit-system`
facade, so re-exporting the explainer there closes an import cycle that leaves
`TRAINABLE_UNITS` / `BUILDINGS` undefined at load time. `src/adapters/input` and its tests import
`getMovementBlockerReason` from `@/systems/unit-movement-explainer` directly.

## (full) A unit that has acted does not walk

`getUnitMovementBudget` (`unit-movement-legality.ts`) is the one answer to "how many points may this unit spend
walking right now?": 0 once `hasActed` is set, else `movementPointsLeft`. The resolver, `getMovementRangeDetails` and
the decomposed `getMovementRange` all start from it, and a refusal is the typed `'already-acted'` ("This unit has
already acted this turn."). So an executor that marks an action spent and forgets to zero movement cannot leave live
movement behind (propagandist Rally/Undermine and every heroic command did, `aadd00d61`).

Two named exceptions, both meaning "`hasActed` does not mean spent here":
- a trader with `committedToRouteId`: establishing the route sets `hasActed`, and the route runner then walks it each
  round with fresh movement;
- a Seize the Moment grant (#1807): the marker's presence this turn is the granted walking budget
  (`issueSeizeTheMoment` wrote `SEIZE_GRANT_MOVEMENT_POINTS`), spent as movement however the map allows — one step, or
  two half-cost road steps — exactly like a fresh unit's points. `spent` does not end the walking (the points are
  movement money); it ends the *attack* permission, which is `canSpendUnitAction`'s to judge.

Pinned by `movement-resolver.test.ts` "a unit that has acted cannot also walk" and its #1807 sibling describe.

## (full) Spies never enter a city they do not own

A spy unit treats every city its owner does not hold as a blocker, **allied cities included**
(`getBlockingMapEntitiesByHex` adds them for `isSpyUnitType`), and the explicit city-entry
exemption (`foreignCityEntryId`) never applies to a spy. So walking, pathing, the range BFS,
transport unload and `assertNoIllegalBlockingOccupancy` all agree, and the refusal copy is
`SPY_FOREIGN_CITY_MESSAGE` (`getBlockingMapEntityMessage`). Infiltration is an adjacent action:
`getInfiltrationTargetCity` (`espionage-infiltration-target.ts`) is the one answer for the
selected-unit panel's Infiltrate button, the player's command and the AI (a rival major
civilization's city at distance 1). A failed, uncaught attempt leaves the spy where it stood. A city the civ already has a spy inside
(`hasSpyInsideCity`: stationed, on a mission or cooling down) is never an AI spy's destination and its
infiltration is skipped, so a second spy cannot idle beside it (#1723).
Before this, a parked foreign spy locked the owner out of its own city and stacked with whatever
the city trained; schema 39 (`spies-leave-foreign-cities`) moves such a spy out of an older save.
Pinned by `unit-movement-system.test.ts`, `save-state-invariants.test.ts`,
`selection-controller.test.ts`, `ai-espionage.test.ts` and the save-compat matrix.

## (full) World-actor step/spawn placement (#994)

Beast and barbarian raider AI (`beast-system.ts`'s `processBeasts`, `barbarian-system.ts`'s
`processPurposefulBarbarians`) choose their own next step / spawn tile with a hand-rolled
candidate filter (leash radius, terrain passability, an `occupied`-units set) — not a full
`resolveUnitMoveIntent` walk, and not a call to `moveUnitWithZoneOfControl`/`moveUnit` either
(the `barbarians` and `beasts` round phases under `src/engine/turn/round-phases/` apply the resulting order with a raw `unit.position = …` spread), so neither
the `Unit`-taking blocking predicates nor the low-level-mover source rule ever saw them. An
AI-playability run caught a beast standing on a foreign city tile as a direct result (#994) —
`getBlockingMapEntitiesByHex`/`getBlockingMapEntityKeys` require a live `Unit`, which a
not-yet-spawned beast or raider doesn't have.

`getBlockingMapEntitiesByOwner` / `getBlockingMapEntityKeysForOwner` (`unit-movement-legality.ts`)
are the same single source of truth keyed by `ownerId: string` instead of a `Unit` — every
`Unit`-taking predicate above delegates to them internally. Both `processBeasts` and
`processPurposefulBarbarians` now filter their own candidate tiles through
`getBlockingMapEntityKeysForOwner(state, BEAST_OWNER | 'barbarian')`, computed once per turn
(owner-keyed, not per-instance) by the caller. This is the correct shape for this family: not a
`resolveUnitMoveIntent` walk (no player-chosen destination, no movement-point path cost — a beast
spends a flat one point per step), and not a `moveUnitWithZoneOfControl` call either (nothing
world-actor here calls it), so it does not fit the `movement-contract-exempt` annotation literally
— but it is the same principle as that annotation: a world-actor mover that consults the canonical
blocking rule directly rather than re-deriving it, documented here instead of at an unmatched call
site.

**Any future world-actor system that places a unit without going through `executeUnitMove`/
`moveUnitWithZoneOfControl` (a new crisis force, a new spawn system) must consult
`getBlockingMapEntityKeysForOwner` (or a live-`Unit` predicate above) for its own candidate
filtering — never re-derive foreign-city/barbarian-camp/pirate-enclave blocking from scratch, and
never assume "no blockers reachable" without checking, the mistake this file's own pirate exemption
comment already earns its keep by stating explicitly.**

