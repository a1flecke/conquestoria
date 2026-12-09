---
paths:
  - "src/systems/unit-movement-system.ts"
  - "src/systems/unit-movement-validation.ts"
  - "src/systems/unit-movement-explainer.ts"
  - "src/systems/unit-system.ts"
  - "src/systems/unit-low-level-move.ts"
  - "src/systems/unit-lifecycle.ts"
  - "src/systems/unit-healing.ts"
  - "src/systems/unit-movement-cost.ts"
  - "src/systems/unit-movement-legality.ts"
  - "src/systems/unit-pathfinding.ts"
  - "src/systems/unit-movement-queries.ts"
  - "src/systems/territorial-access.ts"
  - "src/systems/unit-definitions.ts"
  - "src/systems/airborne-system.ts"
  - "src/systems/transport-system.ts"
  - "src/systems/pirate-system.ts"
  - "src/systems/pirate-behavior.ts"
  - "src/ai/**"
  - "src/app/controllers/**"
  - "tests/systems/movement-resolver.test.ts"
---

# Movement Action Contract (#1025)

The generalisation of `balance-city-assault.md`'s `resolveCityInteraction` convention to the
**movement action family**. Grew out of #1025, after the movement legality rule had to be
re-established for a different executor four separate times (#843, #845, #965, #970).

## The one resolver, the one executor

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
(`getMovementBlockerReason` — see below). `unit-system.ts` is a deprecated shrink-only facade (#1010) that no module imports; unit lifecycle, healing, order-state and player-facing copy have their own modules (`unit-lifecycle`, `unit-healing`, `unit-order-state`, `unit-descriptions`), and the low-level position movers live in the guarded `unit-low-level-move.ts`. Layering is guarded by
`tests/app/architecture-boundaries.test.ts`: pathfinding→cost,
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
`TRAINABLE_UNITS` / `BUILDINGS` undefined at load time. `src/input` and its tests import
`getMovementBlockerReason` from `@/systems/unit-movement-explainer` directly.

## A unit that has acted does not walk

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

## The sibling movement actions

Paradrop, air assault and transport unload are *different actions* with the same shape —
a typed `can*` predicate plus an `execute*`, both already sharing `getBlockingMapEntityAt`
(post-#970) and a reason→copy map (`PARADROP_FAILURE_MESSAGES`, `BLOCKING_MAP_ENTITY_MESSAGES`):

| Action | Resolver | Executor | File |
|---|---|---|---|
| Paradrop | `canParadrop` | `executeParadrop` | `airborne-system.ts` |
| Air assault | `canAirAssault` | `executeAirAssault` | `airborne-system.ts` |
| Transport unload | `canUnloadUnitFromTransport` | `unloadUnitFromTransport` | `transport-system.ts` |

They are not folded into `resolveUnitMoveIntent` (a paradrop is not a walk), but they follow
the same rule: **anything a `can*` offers must be executable, anything it withholds comes back
as a typed reason with player-facing copy, and the executor never re-derives legality.**

**A based aircraft is never walked (#1331).** `validateUnitMove` refuses any unit with `airBase` (`'air-based'`),
`getMovementRangeDetails` offers it nothing, and `getIdleExplorerUnitIds` never selects it: its position is its base's
position (`assertAirBaseIntegrity`), and only rebase / `baseNewAirUnit` / carrier sync write both together. A new
generic mover needs no aircraft check of its own; it inherits this one from the resolver.

## Spies never enter a city they do not own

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

## Territorial access (#871)

"May this unit enter territory owned by that polity?" is a **fourth, separate** legality question,
answered once by `src/systems/territorial-access.ts` (a leaf: it imports no movement module).
It is a peer of the map-entity blocker, not a `BlockingMapEntity` variant: a blocker occupies one
tile; sovereignty is a standing permission over every tile a polity owns and follows treaties. The
four questions stay separate: terrain/domain (`unit-movement-cost`), occupancy
(`unit-movement-legality`), **territorial access (here)**, and the special-action `can*` rules.

`tile.owner` is the only sovereignty fact. Access is *derived* from it plus the treaty/war records
on every call — nothing is persisted, so there is no save migration and save/reload cannot change
an outcome.

**Relationship matrix** (`classifyTerritorialRelation`; only `closed` denies):

| Mover's owner vs tile owner | Result |
|---|---|
| same owner / unclaimed | open |
| at war | open (war is the explicit act; pathfinding never causes it) |
| alliance, Open Borders | open |
| overlord ↔ vassal (either direction) | open |
| non-aggression pact, trade agreement, defensive league only | **closed** — a promise not to attack is not permission to be present |
| peaceful major civ, no access agreement (met or unmet) | **closed** |
| city-state, barbarian, dead civ (`non-sovereign`) | open — no diplomatic standing exists to grant or refuse |

**Mover matrix** (`BORDER_OBEDIENCE`, derived from owner kind + `UNIT_DEFINITIONS.domain` +
`UNIT_CLASS_BY_TYPE`, never a hardcoded list): only `armed-land` obeys. Civilians (settler, worker,
missionary, caravan, expedition, Great General), recon, spies, naval and air are exempt (naval/air
are #883/#884's), as are all non-major owners (barbarians, pirates, beasts, crisis forces, rebels,
city-state units). Cargo carries its own category: a naval hull is exempt but the armed unit it
unloads is not, so unload/paradrop/air-assault check the landing tile.

**One rule, derived once.** `getDeniedTerritoryOwners(state, unit)` projects the relation rule into
a set of owner ids, computed once per resolve/range/path call; per-tile lookup is O(1)
(`isTileDeniedBy`). `findPath` takes it as plain data (`deniedOwnerIds`) exactly like
`blockedHexKeys`, so pathfinding stays below legality. Every consumer of "may this land here?"
asks it: `validateUnitMove` (destination + every path step → `'closed-border'`), the range BFS
(`getMovementRangeDetails` and the decomposed `getMovementRange`), transport unload, paradrop / air
assault (`getParadropTargets`/`canParadrop`/…), auto-explore, tap intent, and every `findPath`
caller that routes an armed land unit (journey, AI upgrades, AI plan travel estimates,
`planNeedsTransport`). `tests/app/architecture-boundaries.test.ts` pins the consumer list and that
no movement module reads treaty types itself.

**Egress is stateless.** The owner of the tile a unit currently stands on is never in its denied
set. A unit caught inside by a treaty ending / peace / released vassal can always keep moving
inside and leave, but cannot re-enter once out — no teleport, no persisted grace timer, no
dead-lock. `emitAccessLossNotices` (called by `makeMajorPeace`, vassal release/independence/tick and
the break-treaty action) tells each affected owner **once, at the transition**
(`diplomacy:access-lost`; names no civilization).

**Information.** Legality is omniscient (`tile.owner`); the explanation is viewer-scoped: the
knowledge projection blanks `owner` on unexplored tiles, and the refusal copy names no
civilization. AI legality is the same resolver, and the AI's own planning reads only its own
relations plus its fog-bounded known map.

Deliberately not here: implicit war on entry (never), what a relationship *supports* once entry is
legal — supply, healing, basing — which is #870's decision using the same `TerritorialRelation`
vocabulary, and naval/air access (#883/#884).

### World-actor step/spawn placement (#994)

Beast and barbarian raider AI (`beast-system.ts`'s `processBeasts`, `barbarian-system.ts`'s
`processPurposefulBarbarians`) choose their own next step / spawn tile with a hand-rolled
candidate filter (leash radius, terrain passability, an `occupied`-units set) — not a full
`resolveUnitMoveIntent` walk, and not a call to `moveUnitWithZoneOfControl`/`moveUnit` either
(the `barbarians` and `beasts` round phases under `src/core/round-phases/` apply the resulting order with a raw `unit.position = …` spread), so neither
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

## Enforcement

`scripts/check-src-rule-violations.sh` and its `.claude/hooks/check-src-edit.sh` mirror flag any
call to the low-level position movers (`moveUnitWithZoneOfControl(`, `moveUnit(`) **outside**
`unit-low-level-move.ts` (defines them) and `unit-movement-system.ts` (the canonical executor). Since #1010 the
movers are also **unreachable by import**: they are not re-exported by any facade, and
`tests/app/architecture-boundaries.test.ts` pins the exact importers (the executor plus the two
world-actor `movement-contract-exempt` sites, `pirate-system.ts` and `pirate-behavior.ts`), so a new
caller fails the architecture test even before the call-shape rule runs. A
genuinely special world-actor path marks the call line:

```ts
moveUnitWithZoneOfControl(state, unit, coord, cost); // movement-contract-exempt: <reason>
```

Current exemptions (world actors, ocean/coast-only, no `getBlockingMapEntityAt` entity
reachable): `pirate-system.ts` raider step, `pirate-behavior.ts` armada placement.
`tests/hooks/check-src-edit.test.sh` covers the pass/block/exempt/sanctioned cases;
`tests/app/architecture-boundaries.test.ts` asserts no new movement executor appears.

## Rule

Any new way to move a unit — an ability, a world actor, an automation mode — goes through `resolveUnitMoveIntent` / `executeValidatedUnitMove`, OR adds
a sibling `can*`/`execute*` pair to this table with a typed reason channel, OR marks a
world-actor call `movement-contract-exempt: <reason>` and adds a row above. Never a fifth
ad-hoc `moveUnitWithZoneOfControl` caller. Any mover or landing that can put an armed land unit on a
tile also asks `territorial-access` (see above) — never a hand-rolled `tile.owner !== unit.owner`.
