import { requireIndex } from '@/systems/record-entry';
import type { GameState, HexCoord, Unit, UnitType, VisibilityMap } from '@/core/types';
import type { EventBus } from '@/kernel/event-bus';
import { getVisibility } from '@/systems/fog-of-war';
import { isUnitConcealedFrom } from '@/systems/concealment';
import { hexKey, mapDistance, mapHexesInRange } from '@/kernel/hex-utils';
import { buildUnitOccupancy, getUnitIdsAtCoord } from '@/systems/unit-occupancy';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import {
  canHullEnterOcean,
  getFreightPassageEntryDenial,
  getMovementStepCostFor,
  isEnterableMovementTile,
  movementStepCostParamsForType,
} from '@/systems/unit-movement-cost';
import { getBlockingMapEntitiesByHex, getBlockingMapEntityMessage, getUnitMovementBudget, type UnitMovementBlockerCode, type BlockingMapEntity } from '@/systems/unit-movement-legality';
import { isSpyUnitType } from '@/systems/spy-unit-types';
import { findPath, minimumStepCost } from '@/systems/unit-pathfinding';
import { getDeniedTerritoryOwners, isTileDeniedBy, TERRITORIAL_ACCESS_MESSAGE } from '@/systems/territorial-access';
import { getZoneOfControlKeys } from '@/systems/zone-of-control-system';

export function isWorkerTaskInProgress(tile: GameState['map']['tiles'][string] | undefined, task: NonNullable<GameState['units'][string]['workerTask']>): boolean {
  if (!tile) return false;
  if (task.action === 'build_road') return (tile.roadTurnsLeft ?? 0) > 0;
  return tile.improvement === task.action && tile.improvementTurnsLeft > 0;
}

/** Read-only construction commitment query, usable without the movement executor. */
export function isWorkerBusy(state: GameState, unitId: string): boolean {
  const unit = state.units[unitId];
  if (!unit || unit.type !== 'worker' || !unit.workerTask) return false;
  const taskKey = hexKey(unit.workerTask.coord);
  const tile = state.map.tiles[taskKey];
  return hexKey(unit.position) === taskKey && isWorkerTaskInProgress(tile, unit.workerTask);
}

/**
 * Movement validation (#1025 / #1010) — the ONE legality + cost answer for ordinary
 * unit movement. Deliberately **omniscient**: it sees the whole `GameState`, because it
 * is what the executor trusts. The viewer-scoped projection of these rejections lives in
 * `unit-movement-queries.ts` (`getMovementBlockerReason`), never here — see #1002.
 *
 * Extracted from `unit-movement-system.ts` so the explainer can depend on it without the
 * cycle `queries → unit-movement-system → unit-system(barrel) → queries`
 * (`moveUnitWithZoneOfControl` genuinely lives in `unit-system.ts`, so that edge cannot go).
 * `unit-movement-system.ts` re-exports everything here for its existing importers.
 */

export type ExecuteUnitMoveOptions =
  | {
      actor: 'player' | 'automation' | 'ai';
      civId: string;
      bus?: EventBus;
      foreignCityEntryId?: string;
    }
  | {
      actor: 'world';
      bus?: EventBus;
    };

declare const validatedUnitMoveBrand: unique symbol;

/**
 * An ordinary-movement command that has passed `resolveUnitMoveIntent` — the
 * canonical legality + cost check for the movement family (#1025). Only
 * `resolveUnitMoveIntent` can produce one (`validatedUnitMoveBrand` is an
 * un-nameable `unique symbol`, so no other module can construct this shape), and
 * `executeValidatedUnitMove` is the only executor that consumes one. A new
 * movement executor goes through this pair, never `moveUnitWithZoneOfControl`
 * directly — see `.claude/rules/movement-actions.md` and the `check-src-edit`
 * source rule that enforces it.
 */
export interface ValidatedUnitMove {
  readonly [validatedUnitMoveBrand]: true;
  readonly unitId: string;
  readonly from: HexCoord;
  readonly to: HexCoord;
  readonly path: HexCoord[];
  readonly cost: number;
  readonly options: ExecuteUnitMoveOptions;
}

/** The typed rejection shape shared by validation and execution. */
export type MovementRejection = {
  ok: false;
  from: HexCoord;
  to: HexCoord;
  path: HexCoord[];
  reason: UnitMovementBlockerCode | 'missing-unit';
  message: string;
  revealedTiles: [];
  discoveredWonders: [];
};

export type UnitMoveValidationResult =
  | { ok: true; from: HexCoord; to: HexCoord; path: HexCoord[]; cost: number }
  | MovementRejection;

/**
 * Either a `command` an executor can run, or a typed rejection carrying
 * player-facing `message` copy. Previews, AI and executors all consult this one
 * function rather than recomputing movement legality/cost independently.
 */
export type MoveResolution =
  | { ok: true; command: ValidatedUnitMove }
  | MovementRejection;

function movementFailure(
  from: HexCoord,
  to: HexCoord,
  path: HexCoord[],
  reason: UnitMovementBlockerCode | 'missing-unit',
  message: string,
): MovementRejection {
  return {
    ok: false,
    from,
    to,
    path,
    reason,
    message,
    revealedTiles: [],
    discoveredWonders: [],
  };
}

export function getOwnerCompletedTechs(state: GameState, owner: string): readonly string[] {
  return state.civilizations[owner]?.techState.completed ?? [];
}

export function getImpassableReason(
  unitType: UnitType,
  terrain: string,
): { reason: UnitMovementBlockerCode; message: string } {
  const domain = UNIT_DEFINITIONS[unitType].domain ?? 'land';
  if (domain === 'naval' && terrain === 'ocean' && !canHullEnterOcean(unitType)) {
    return {
      reason: 'requires-ocean-hull',
      message: "This ship can't survive the open sea — upgrade it to go further.",
    };
  }
  // #1025 MR4: a naval unit tapping land gets the specific message the tap explainer
  // already used, so the executor and the preview cannot disagree on copy.
  if (domain === 'naval') {
    return { reason: 'impassable-terrain', message: 'Naval units cannot move on land.' };
  }
  if (terrain === 'ocean' || terrain === 'coast') {
    return { reason: 'impassable-water', message: 'Land units cannot cross water yet.' };
  }
  return { reason: 'impassable-terrain', message: 'This terrain cannot be entered.' };
}

function normalizeDestination(state: GameState, coord: HexCoord): HexCoord {
  if (!state.map.wrapsHorizontally) return { ...coord };
  return { ...coord, q: ((coord.q % state.map.width) + state.map.width) % state.map.width };
}

export function validateUnitMove(
  state: GameState,
  unitId: string,
  to: HexCoord,
  options: ExecuteUnitMoveOptions,
): UnitMoveValidationResult {
  const unit = state.units[unitId];
  if (!unit) return movementFailure(to, to, [to], 'missing-unit', 'Unit not found');

  const from = { ...unit.position };
  const target = normalizeDestination(state, to);
  if (unit.transportId) {
    return movementFailure(from, target, [from], 'occupied', 'Loaded units cannot move until they unload.');
  }
  // #1330: a based aircraft's position IS its base's position (assertAirBaseIntegrity); walking it
  // detaches the two. It moves only through rebase/missions, which write both together.
  if (unit.airBase) {
    return movementFailure(from, target, [from], 'air-based', 'Aircraft fly missions or rebase; they do not move like ground units.');
  }

  const tile = state.map.tiles[hexKey(target)];
  if (!tile) return movementFailure(from, target, [from], 'unknown-tile', 'Too far away to spot.');

  const blockingEntitiesByHex = getBlockingMapEntitiesByHex(state, unit);
  const blockingEntity = blockingEntitiesByHex.get(hexKey(target)) ?? null;
  // An explicit city entry (an assault or conquest) is never available to a spy: it works on a
  // foreign city from the adjacent tile.
  const mayEnterExplicitly = (entity: BlockingMapEntity) => options.actor !== 'world'
    && options.foreignCityEntryId === entity.entityId
    && !isSpyUnitType(unit.type);
  if (blockingEntity && !mayEnterExplicitly(blockingEntity)) {
    return movementFailure(
      from,
      target,
      [from, target],
      blockingEntity.reason,
      getBlockingMapEntityMessage(unit, blockingEntity),
    );
  }

  // #871: territorial access is a peer of the blocker above, not a variant of it -- one set of
  // denied owners derived once here (and once per range/path call elsewhere), then a constant-time
  // per-tile lookup. Pathfinding never declares war: a closed border is a plain rejection.
  const deniedOwners = getDeniedTerritoryOwners(state, unit);
  if (isTileDeniedBy(deniedOwners, tile)) {
    return movementFailure(from, target, [from, target], 'closed-border', TERRITORIAL_ACCESS_MESSAGE);
  }

  const completedTechs = getOwnerCompletedTechs(state, unit.owner);
  const domain = UNIT_DEFINITIONS[unit.type].domain ?? 'land';
  const movementContext = {
    unit,
    completedTechs,
    freightPassageVisibility: state.civilizations[unit.owner]?.visibility,
  };
  const costParams = movementStepCostParamsForType(unit.type, domain, {
    completedTechs,
    freightPassageVisibility: movementContext.freightPassageVisibility,
    owner: unit.owner,
  });
  if (!isEnterableMovementTile(costParams, tile)) {
    const blocker = getImpassableReason(unit.type, tile.terrain);
    const message = getFreightPassageEntryDenial(costParams, tile) ?? blocker.message;
    return movementFailure(from, target, [from, target], blocker.reason, message);
  }

  const occupancy = buildUnitOccupancy(state.units);
  const occupants = getUnitIdsAtCoord(occupancy, target).filter(id => id !== unitId);
  const hasHostileOccupant = occupants.some(id => occupancy.ownersByUnitId[id] !== unit.owner);
  if (hasHostileOccupant) {
    return movementFailure(from, target, [from, target], 'occupied', 'An enemy unit is blocking the way.');
  }

  // #998: the BFS behind `getMovementRangeDetails` already treats a blocking map entity as
  // impassable and routes around it; `findPath`'s A* previously had no such awareness and could
  // pick a shorter path straight through one, which the check below then rejected wholesale —
  // even when a walkable detour to the same `target` existed within the mover's movement points.
  // Try the detour-aware path first; when no detour exists at all, fall back to the plain
  // (blocking-unaware) path so the rejection below still names the SPECIFIC entity in the way
  // (`foreign-city` / `barbarian-camp` / `pirate-enclave`) rather than a generic `unreachable`.
  const blockedHexKeys = new Set(blockingEntitiesByHex.keys());
  let path = findPath(from, target, state.map, domain, { ...movementContext, blockedHexKeys, deniedOwnerIds: deniedOwners })
    ?? findPath(from, target, state.map, domain, movementContext);
  if (!path) return movementFailure(from, target, [from], 'unreachable', 'No passable route to that tile.');
  const crossesHostile = (route: HexCoord[]) => route.slice(1, -1).some(coord =>
    getUnitIdsAtCoord(occupancy, coord).some(id =>
      id !== unitId && occupancy.ownersByUnitId[id] !== unit.owner));
  if (crossesHostile(path)) {
    // Plan detours around observed units only. A hidden blocker must still
    // stop movement, never reveal itself via an unexplained change of path.
    if (options.actor === 'world') {
      return movementFailure(from, target, path, 'occupied', 'An enemy unit is blocking the way.');
    }
    for (const key of getSeenForeignOccupiedKeys(state, unit.owner, options.civId, occupancy)) blockedHexKeys.add(key);
    const detour = findPath(from, target, state.map, domain, {
      ...movementContext, blockedHexKeys, deniedOwnerIds: deniedOwners,
    });
    if (!detour) return movementFailure(from, target, path, 'occupied', 'An enemy unit is blocking the way.');
    path = detour;
  }

  const visibility = options.actor === 'world'
    ? undefined
    : state.civilizations[options.civId]?.visibility;
  const isPlayerControlledMove = options.actor !== 'automation'
    && options.actor !== 'ai'
    && options.actor !== 'world';
  const budget = getUnitMovementBudget(unit, state.turn);
  const distance = mapDistance(state.map, from, target);
  const costOf = (route: readonly HexCoord[]): number => {
    let total = 0;
    for (let i = 1; i < route.length; i++) {
      total += getMovementStepCostFor(costParams, state.map, requireIndex(route, i - 1), requireIndex(route, i));
    }
    return total;
  };

  // The range offers a tile when some way to it is free of zones of control, and the search above knows nothing of
  // them. So a route that a zone the owner can see would end early gives way to the cheapest one that arrives. As
  // above, an unseen enemy changes nothing here: it stops the unit on the way. The first route is the
  // cheapest there is, so when it is over budget no other can replace it.
  if (options.actor !== 'world' && visibility && path.length > 2 && costOf(path) <= budget) {
    const zoneKeys = getZoneOfControlKeys(state, unit, source => isUnitSeen(state, source, unit.owner, visibility));
    if (path.slice(1, -1).some(coord => zoneKeys.has(hexKey(coord)))) {
      const avoidedKeys = new Set([
        ...blockedHexKeys, ...zoneKeys, ...getSeenForeignOccupiedKeys(state, unit.owner, options.civId, occupancy),
      ]);
      // A player's unit is refused a longer route into the unexplored, so none is offered.
      if (isPlayerControlledMove) {
        const reach = Math.floor(budget / minimumStepCost(domain, completedTechs));
        for (const coord of mapHexesInRange(state.map, from, reach)) {
          if (getVisibility(visibility, coord) === 'unexplored') avoidedKeys.add(hexKey(coord));
        }
      }
      const openRoute = findPath(from, target, state.map, domain, {
        ...movementContext, blockedHexKeys: avoidedKeys, deniedOwnerIds: deniedOwners, maxCost: budget,
      });
      if (openRoute) {
        path = openRoute;
      } else if (distance === 1 && budget >= 1 && costOf([from, target]) < Infinity) {
        path = [from, target]; // a forced march, as the range offers it
      }
    }
  }
  // Every choice above rests on what the owner can see, so whoever still stands on the route is hidden.
  if (crossesHostile(path)) {
    return movementFailure(from, target, path, 'occupied', 'An enemy unit is blocking the way.');
  }

  let blockedPathEntity: BlockingMapEntity | undefined;
  for (const coord of path.slice(1)) {
    if (isTileDeniedBy(deniedOwners, state.map.tiles[hexKey(coord)])) {
      return movementFailure(from, target, path, 'closed-border', TERRITORIAL_ACCESS_MESSAGE);
    }
    const entity = blockingEntitiesByHex.get(hexKey(coord)) ?? null;
    if (!entity) continue;
    const isExplicitEntryToThisEntity = mayEnterExplicitly(entity) && hexKey(coord) === hexKey(target);
    if (!isExplicitEntryToThisEntity) {
      blockedPathEntity = entity;
      break;
    }
  }
  if (blockedPathEntity) {
    return movementFailure(
      from,
      target,
      path,
      blockedPathEntity.reason,
      getBlockingMapEntityMessage(unit, blockedPathEntity),
    );
  }

  if (
    isPlayerControlledMove
    && visibility
    && path.length > 2
    && path.slice(1).some(coord => getVisibility(visibility, coord) === 'unexplored')
  ) {
    return movementFailure(from, target, path, 'unexplored', 'Move one step at a time into unexplored territory.');
  }

  let cost = costOf(path);
  // #1934: the range offers a neighbour as a forced march whatever entering it costs, but the cheapest path to it can
  // be a detour (corpus-tiber: a road beside a mountain across a river), which is no single step. Take the step itself
  // when the detour is over budget and the step is enterable. A neighbour reached only by a passage approach keeps it.
  const directCost = distance === 1 && path.length > 2 && cost > budget && budget >= 1
    ? costOf([from, target]) : Infinity;
  if (directCost !== Infinity) {
    path = [from, target];
    cost = directCost;
  }
  const forcedMarch = distance === 1 && path.length === 2
    && budget >= 1 && cost > budget;
  if (!forcedMarch && cost > budget) {
    return unit.hasActed && budget === 0
      ? movementFailure(from, target, path, 'already-acted', 'This unit has already acted this turn.')
      : movementFailure(from, target, path, 'insufficient-movement', 'Not enough movement left this turn.');
  }

  return { ok: true, from, to: target, path, cost };
}

/** Whether `visibility` shows this unit now and it is not concealed from `moverOwner`: the units a route may react to. */
function isUnitSeen(state: GameState, other: Unit, moverOwner: string, visibility: VisibilityMap): boolean {
  return getVisibility(visibility, other.position) === 'visible' && !isUnitConcealedFrom(state, other, moverOwner);
}

/**
 * The tiles a unit of another owner holds that `viewerId` can see now: the units a mover may plan around. The resolver
 * detours around these and no others, so a hidden blocker still stops a move instead of revealing itself through a
 * changed path; the journey walk plans around the same set (#1934).
 */
export function getSeenForeignOccupiedKeys(
  state: GameState,
  moverOwner: string,
  viewerId: string,
  occupancy = buildUnitOccupancy(state.units),
): Set<string> {
  const visibility = state.civilizations[viewerId]?.visibility;
  const keys = new Set<string>();
  if (!visibility) return keys;
  for (const [key, ids] of Object.entries(occupancy.unitIdsByHex)) {
    if (ids.some(id => {
      const other = state.units[id];
      return !!other && other.owner !== moverOwner && isUnitSeen(state, other, moverOwner, visibility);
    })) keys.add(key);
  }
  return keys;
}

/**
 * Canonical movement resolver (#1025): validate a move intent and either hand
 * back a `ValidatedUnitMove` command or a typed rejection with player-facing
 * copy. This is the single source of truth the preview, the AI and the executor
 * share — nothing recomputes movement legality or cost on its own.
 */
export function resolveUnitMoveIntent(
  state: GameState,
  unitId: string,
  to: HexCoord,
  options: ExecuteUnitMoveOptions,
): MoveResolution {
  const validation = validateUnitMove(state, unitId, to, options);
  if (!validation.ok) return validation;
  return {
    ok: true,
    command: {
      unitId,
      from: validation.from,
      to: validation.to,
      path: validation.path,
      cost: validation.cost,
      options,
    } as ValidatedUnitMove,
  };
}
