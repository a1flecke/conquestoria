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

`balance-city-assault.md`'s single-resolver convention, applied to movement after its legality rule had to be
re-established for a different executor four times (#843, #845, #965, #970). Long forms:
`docs/rules-rationale/movement-actions.md`.

## The one resolver, the one executor

| Step | Function | Contract |
|---|---|---|
| Resolve | `resolveUnitMoveIntent(state, unitId, to, options)` | `{ ok: true, command: ValidatedUnitMove }` or a typed rejection `{ ok: false, reason, message, … }` |
| Execute | `executeValidatedUnitMove(state, command)` | Accepts **only** a `ValidatedUnitMove`; its brand is an un-nameable `unique symbol`, so a bypass is a compile error |
| Convenience | `executeUnitMove(state, unitId, to, options)` | resolve → execute |

- **Previews, AI and executors all consult `resolveUnitMoveIntent`**; nothing recomputes movement legality or cost.
  The range BFS (`getMovementRangeDetails`) is derived from the same primitives (`getMovementStepCost`,
  `getBlockingMapEntityAt`), and a test pins that it agrees with the resolver.
- **Modules (#1010):** `unit-movement-cost.ts` (step cost; pure map + mover, never `GameState`),
  `unit-movement-legality.ts` (the one source of map-entity blockers), `unit-pathfinding.ts` (A* over a deterministic
  `BinaryHeap`; byte-identical routes pinned by `referenceFindPath`), `unit-movement-validation.ts` (the omniscient
  resolver), `unit-movement-queries.ts` (`getMovementRange*`), `unit-movement-explainer.ts`. The low-level movers live
  in the guarded `unit-low-level-move.ts`; `unit-system.ts` is a shrink-only facade nothing imports. Layering
  (pathfinding→cost, validation→cost+legality+pathfinding, explainer→validation, legality→nothing, no cycles) is pinned
  in `architecture-boundaries.test.ts`.
- **The explainer is a viewer-scoped projection, not a second legality.** `getMovementBlockerReason` resolves through
  `resolveUnitMoveIntent`; on a refusal `presentMovementRejectionForViewer` says "Too far away to spot." for an
  unexplored destination, else re-runs the resolver over `projectMovementKnowledgeForViewer` (foreign units only on
  visible tiles, structures on explored ones) and explains only from that, falling back to "Something out of sight is in
  the way." The viewer is always `unit.owner`'s own visibility.
- **Never surface a resolver rejection's `message` to a player.** The tap explainer and the executor-failure toast
  (`explainMovementFailureForViewer`) go through the projection, and the `raw-movement-resolver` boundary rejects a new
  player-facing import of `resolveUnitMoveIntent` / `validateUnitMove`. The knowledge projection is explanation-only:
  never feed it to legality, the executor or the AI.
- Accepted residue: the range highlight is canonical legality and reflects hidden blockers (#998); `unreachable`
  answers terrain connectivity. Parity: `unit-movement-resolver-parity.test.ts`; viewer rule:
  `unit-movement-explainer.test.ts`.
- Import the explainer from `@/systems/unit-movement-explainer` directly; re-exporting it via `unit-system` closes an
  import cycle (`TRAINABLE_UNITS` undefined at load).

## A unit that has acted does not walk

`getUnitMovementBudget` (`unit-movement-legality.ts`) is the one walking budget: 0 once `hasActed`, else
`movementPointsLeft`; the resolver and both range functions start from it, and the refusal is `'already-acted'`. Two
named exceptions: a trader with `committedToRouteId` (the route runner walks it each round), and a Seize the Moment
grant (#1807), whose marker this turn *is* the walking budget; `spent` ends only the attack permission
(`canSpendUnitAction`). Pinned by `movement-resolver.test.ts` "a unit that has acted cannot also walk".

## The sibling movement actions

Paradrop (`canParadrop`/`executeParadrop`), air assault (`canAirAssault`/`executeAirAssault`, both `airborne-system.ts`)
and transport unload (`canUnloadUnitFromTransport`/`unloadUnitFromTransport`, `transport-system.ts`) are separate
actions, not walks, sharing `getBlockingMapEntityAt` and reason→copy maps. Same rule: **anything a `can*` offers is
executable, anything it withholds is a typed reason with player-facing copy, and the executor never re-derives
legality.**

**A based aircraft is never walked (#1331):** `validateUnitMove` refuses a unit with `airBase` (`'air-based'`), the range
offers it nothing, and auto-explore never picks it; only rebase / `baseNewAirUnit` / carrier sync move it.

## Spies never enter a city they do not own

A spy treats every city its owner does not hold as a blocker, allies included (`getBlockingMapEntitiesByHex` for
`isSpyUnitType`), and `foreignCityEntryId` never applies to it, so walking, pathing, the range BFS, unload and
`assertNoIllegalBlockingOccupancy` agree (copy: `SPY_FOREIGN_CITY_MESSAGE`). Infiltration is an adjacent action:
`getInfiltrationTargetCity` is the one answer for the panel button, the player command and the AI. A city that already
holds this civ's spy (`hasSpyInsideCity`) is never an AI spy's destination (#1723). Schema 39 moves an old parked spy out.

## Territorial access (#871)

Entering territory owned by another polity is a separate legality question answered only by
`src/systems/territorial-access.ts`; its relation and mover matrices, consumers and egress rule are in
`.claude/rules/territorial-access.md`. Any mover or landing that can put an armed land unit on a tile asks it, never
a hand-rolled `tile.owner !== unit.owner`.

### World-actor step/spawn placement (#994)

World actors that choose their own step or spawn tile (`processBeasts`, `processPurposefulBarbarians`) do not walk
through `resolveUnitMoveIntent`, so they filter candidates with the owner-keyed blocker set
`getBlockingMapEntityKeysForOwner(state, ownerId)` (`unit-movement-legality.ts`), computed once per turn; every
`Unit`-taking blocker predicate delegates to it. **Any new world-actor system that places a unit without
`executeUnitMove`/`moveUnitWithZoneOfControl`** (a crisis force, a spawn system) consults it too: never re-derive
foreign-city / camp / pirate-enclave blocking, and never assume no blocker is reachable. The incident and history are
in `docs/rules-rationale/movement-actions.md`.

## Enforcement

The source rule (`check-src-rule-violations.sh` + the `check-src-edit.sh` mirror) flags `moveUnitWithZoneOfControl(` /
`moveUnit(` outside `unit-low-level-move.ts` and `unit-movement-system.ts`, and `architecture-boundaries.test.ts` pins
their exact importers, so a new caller fails before the call-shape rule runs. A genuine world-actor exception marks the
line `// movement-contract-exempt: <reason>`; current ones: `pirate-system.ts` raider step, `pirate-behavior.ts` armada
placement (ocean/coast only, no blocker reachable). Cases: `tests/hooks/check-src-edit.test.sh`.

## Rule

Any new way to move a unit — an ability, a world actor, an automation mode — goes through `resolveUnitMoveIntent` / `executeValidatedUnitMove`, OR adds
a sibling `can*`/`execute*` pair to this table with a typed reason channel, OR marks a
world-actor call `movement-contract-exempt: <reason>` and adds a row above. Never a fifth
ad-hoc `moveUnitWithZoneOfControl` caller. Any mover or landing that can put an armed land unit on a
tile also asks `territorial-access` (see above) — never a hand-rolled `tile.owner !== unit.owner`.
