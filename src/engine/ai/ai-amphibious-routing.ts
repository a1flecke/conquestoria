/**
 * #1066 -- see docs/superpowers/specs/2026-09-13-issue-1066-amphibious-objective-routing-design.md
 * for the full design rationale (this is an application of Hierarchical
 * Pathfinding A*'s cluster/portal abstraction, reusing this codebase's
 * existing `tile.regionKey` landmass partition as the cluster layer).
 */
import type { GameMap, GameState, HexCoord, Unit } from '@/core/types';
import type { AIPlanReason, AIStrategicPlan } from '@/core/types/ai';
import { BinaryHeap } from '@/kernel/binary-heap';
import { mapDistance, hexKey, mapNeighbors } from '@/kernel/hex-utils';
import {
  getMovementCostForUnit, getMovementCostForUnitInContext, getMovementStepCost, getMovementStepCostFor,
  movementStepCostParamsForType,
} from '@/systems/unit-movement-cost';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { findPath } from '@/systems/unit-pathfinding';
import { canUnitOccupyCity } from '@/systems/city-capture-system';
import { getDeniedTerritoryOwners } from '@/systems/territorial-access';
import {
  getTransportCapacity, getTransportCargoUsed, getUnitCargoSize, isLandUnitCompatibleWithShip,
} from '@/systems/transport-system';
import { countAIStrategicRoleCapabilities } from '@/systems/unit-strategic-roles';
import { entryOf, requireIndex } from '@/systems/record-entry';
import { requireMajorCiv } from '@/systems/civilization-liveness';

export interface RegionCrossing {
  targetRegionKey: string;
  /** Tile on the origin's own landmass where the unit would embark. */
  embarkTile: HexCoord;
  /** Tile on the target's landmass where the unit would disembark. */
  disembarkTile: HexCoord;
  /** Naval-domain tile distance from embarkTile's adjacent water to disembarkTile's adjacent water. */
  navalDistance: number;
}

function isNavalPassable(terrain: string): boolean {
  return getMovementCostForUnit(terrain, 'naval') !== Infinity;
}

function neighborsOf(map: GameMap, coord: HexCoord): HexCoord[] {
  return mapNeighbors(map, coord);
}

interface DepartureApproach {
  start: HexCoord;
  landMovementPoints: number;
  navalMovementPoints: number;
}

/** Minimum land steps from the anchor through charted terrain. */
function landApproachSteps(map: GameMap, start: HexCoord): ReadonlyMap<string, number> {
  const region = map.tiles[hexKey(start)]?.regionKey;
  const steps = new Map([[hexKey(start), 0]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const current = requireIndex(queue, i);
    const nextSteps = steps.get(hexKey(current))! + 1;
    for (const next of neighborsOf(map, current)) {
      const key = hexKey(next);
      const tile = map.tiles[key];
      if (!tile || tile.regionKey !== region || isNavalPassable(tile.terrain) || steps.has(key)) continue;
      steps.set(key, nextSteps);
      queue.push(next);
    }
  }
  return steps;
}

interface QueueEntry {
  key: string;
  embarkKey: string;
  navalDistance: number;
  tripCost: number;
}

/**
 * Find the best departure for each charted landfall. Count the land approach in
 * whole turns converted to sea steps, so a short crossing cannot discard a
 * faster departure before the caller scores the final inland leg.
 */
export function findRegionCrossings(
  map: GameMap,
  originRegionKeys: ReadonlySet<string>,
  approach?: DepartureApproach,
): Map<string, RegionCrossing[]> {
  const crossings = new Map<string, RegionCrossing[]>();
  if (originRegionKeys.size === 0) return crossings;

  const approachSteps = approach ? landApproachSteps(map, approach.start) : undefined;
  const compare = (a: QueueEntry, b: QueueEntry) => a.tripCost - b.tripCost
    || a.navalDistance - b.navalDistance || a.embarkKey.localeCompare(b.embarkKey) || a.key.localeCompare(b.key);
  const queue = new BinaryHeap<QueueEntry>(compare);
  const best = new Map<string, QueueEntry>();
  const recordedLandfalls = new Set<string>();
  const push = (entry: QueueEntry) => {
    const previous = best.get(entry.key);
    if (previous && compare(entry, previous) >= 0) return;
    best.set(entry.key, entry);
    queue.push(entry);
  };

  for (const embarkKey of approachSteps?.keys() ?? Object.keys(map.tiles)) {
    const land = map.tiles[embarkKey];
    if (!land?.regionKey || !originRegionKeys.has(land.regionKey)) continue;
    const approachCost = approach
      ? Math.ceil(approachSteps!.get(embarkKey)! / approach.landMovementPoints) * approach.navalMovementPoints
      : 0;
    for (const water of neighborsOf(map, land.coord)) {
      const key = hexKey(water);
      const tile = map.tiles[key];
      if (!tile || !isNavalPassable(tile.terrain)) continue;
      push({ key, embarkKey, navalDistance: 1, tripCost: approachCost + 1 });
    }
  }

  while (queue.size > 0) {
    const current = queue.pop()!;
    if (best.get(current.key) !== current) continue;
    for (const neighbor of neighborsOf(map, requireIndex(map.tiles, current.key).coord)) {
      const key = hexKey(neighbor);
      const tile = map.tiles[key];
      if (!tile) continue;
      if (isNavalPassable(tile.terrain)) {
        push({ ...current, key, navalDistance: current.navalDistance + 1, tripCost: current.tripCost + 1 });
        continue;
      }
      const targetRegionKey = tile.regionKey;
      if (!targetRegionKey || originRegionKeys.has(targetRegionKey) || recordedLandfalls.has(key)) continue;
      recordedLandfalls.add(key);
      const landfalls = crossings.get(targetRegionKey) ?? [];
      landfalls.push({
        targetRegionKey,
        embarkTile: requireIndex(map.tiles, current.embarkKey).coord,
        disembarkTile: neighbor,
        navalDistance: current.navalDistance,
      });
      crossings.set(targetRegionKey, landfalls);
    }
  }
  return crossings;
}

/**
 * #1866: every charted tile from which a land unit can walk to `destination`, by the same step-cost model
 * `findPath` uses (so a tile is in the set exactly when the inland leg from it has a route). Built
 * backwards from the destination: a neighbour joins when the step from it onto the set is finite. A tile owned by one of
 * `deniedOwnerIds` is only ever a start (a unit may always leave it), never crossed or entered, as in `findPath`.
 */
export function tilesReachingByLand(
  map: GameMap,
  destination: HexCoord,
  deniedOwnerIds?: ReadonlySet<string>,
): ReadonlySet<string> {
  const params = movementStepCostParamsForType(undefined, 'land');
  const reached = new Set([hexKey(destination)]);
  const queue = [destination];
  for (let i = 0; i < queue.length; i++) {
    const current = requireIndex(queue, i);
    const owner = deniedOwnerIds?.size ? map.tiles[hexKey(current)]?.owner : undefined;
    if (owner && deniedOwnerIds?.has(owner)) continue;
    for (const neighbor of neighborsOf(map, current)) {
      const key = hexKey(neighbor);
      if (reached.has(key) || !map.tiles[key]) continue;
      if (getMovementStepCostFor(params, map, neighbor, current) === Infinity) continue;
      reached.add(key);
      queue.push(neighbor);
    }
  }
  return reached;
}

/**
 * #1934: the water on `map` from which a ship can put a unit ashore on `target`'s landmass: every naval-passable tile
 * joined, over naval-passable tiles of `map`, to one beside that landmass. Only tiles present on `map` count, so on a
 * known map this is the water the civ knows reaches the target. `null` when `map` has no tile at `target`, since
 * nothing can then be said about it.
 */
export function waterReachingLandmass(map: GameMap, target: HexCoord): ReadonlySet<string> | null {
  const targetTile = entryOf(map.tiles, hexKey(target));
  if (!targetTile) return null;
  const water = new Set<string>();
  const waterQueue: HexCoord[] = [];
  const seen = new Set([hexKey(target)]);
  const landQueue: HexCoord[] = [];
  if (isNavalPassable(targetTile.terrain)) {
    water.add(hexKey(target));
    waterQueue.push(target);
  } else {
    landQueue.push(target);
  }
  for (let i = 0; i < landQueue.length; i++) {
    for (const neighbor of neighborsOf(map, requireIndex(landQueue, i))) {
      const key = hexKey(neighbor);
      const tile = entryOf(map.tiles, key);
      if (!tile || seen.has(key)) continue;
      seen.add(key);
      if (isNavalPassable(tile.terrain)) {
        water.add(key);
        waterQueue.push(neighbor);
      } else {
        landQueue.push(neighbor);
      }
    }
  }
  for (let i = 0; i < waterQueue.length; i++) {
    for (const neighbor of neighborsOf(map, requireIndex(waterQueue, i))) {
      const key = hexKey(neighbor);
      const tile = entryOf(map.tiles, key);
      if (!tile || water.has(key) || !isNavalPassable(tile.terrain)) continue;
      water.add(key);
      waterQueue.push(neighbor);
    }
  }
  return water;
}

/**
 * #1934: the water on `map` the given ships can sail to from where they are, each by its own passage rules (a coastal
 * hull never crosses open ocean) and never into territory closed to it. A passenger waiting beside other water waits
 * for a ship that cannot come.
 */
export function waterNavigableBy<Ship extends Pick<Unit, 'type' | 'owner' | 'position'>>(
  map: GameMap,
  ships: readonly Ship[],
  completedTechs: readonly string[],
  deniedOwnerIdsFor: (ship: Ship) => ReadonlySet<string> = () => new Set(),
): ReadonlySet<string> {
  const water = new Set<string>();
  for (const ship of ships) {
    const options = { unit: ship, completedTechs: [...completedTechs], deniedOwnerIds: deniedOwnerIdsFor(ship) };
    const sails = (tile: GameMap['tiles'][string]) =>
      Number.isFinite(getMovementCostForUnitInContext(ship, tile.terrain, options))
      && (!tile.owner || !options.deniedOwnerIds.has(tile.owner));
    const seen = new Set([hexKey(ship.position)]);
    const queue: HexCoord[] = [ship.position];
    for (let i = 0; i < queue.length; i++) {
      for (const neighbor of neighborsOf(map, requireIndex(queue, i))) {
        const key = hexKey(neighbor);
        const tile = entryOf(map.tiles, key);
        if (seen.has(key) || !tile || !sails(tile)) continue;
        seen.add(key);
        water.add(key);
        queue.push(neighbor);
      }
    }
    const here = entryOf(map.tiles, hexKey(ship.position));
    if (here && sails(here)) water.add(hexKey(ship.position));
  }
  return water;
}

/**
 * #1866: the nearest tile, in land steps from `unit` over `map`, that touches water a ship can dock on (`coast` or
 * `ocean`, the water `findPathToCity` docks on) and that `canWaitOn` accepts. Steps follow the canonical land step
 * cost and `canEnter`; ties go to the tile nearer `target`, then to the hex key. `null` within `maxSteps` of none.
 *
 * #1934: the water must also reach `target` (`waterReachingLandmass`, or `reachingWater` when the caller has it). The
 * nearest shore once faced water the civ had never seen joined to the target: no transport could reach it, so the
 * ship sailed to the target alone and the passenger waited on that shore for the rest of the plan.
 */
export function findNearestDockingShore(
  map: GameMap,
  unit: Unit,
  target: HexCoord,
  options: {
    completedTechs: readonly string[];
    maxSteps: number;
    canEnter: (key: string, tile: GameMap['tiles'][string]) => boolean;
    canWaitOn: (coord: HexCoord) => boolean;
    reachingWater?: ReadonlySet<string> | null;
  },
): HexCoord | null {
  const params = movementStepCostParamsForType(unit.type, 'land', { completedTechs: [...options.completedTechs], owner: unit.owner });
  const reaching = options.reachingWater !== undefined ? options.reachingWater : waterReachingLandmass(map, target);
  const docksBeside = (coord: HexCoord) => neighborsOf(map, coord).some(neighbor => {
    const key = hexKey(neighbor);
    const terrain = entryOf(map.tiles, key)?.terrain;
    return (terrain === 'coast' || terrain === 'ocean') && (reaching === null || reaching.has(key));
  });
  const targetDistance = (coord: HexCoord) => mapDistance(map, coord, target);
  const seen = new Set([hexKey(unit.position)]);
  let layer: HexCoord[] = map.tiles[hexKey(unit.position)] ? [unit.position] : [];
  for (let steps = 0; layer.length > 0 && steps <= options.maxSteps; steps++) {
    // straight-line: every tile of the layer was walked to; distance only breaks the tie
    const shore = layer.filter(coord => docksBeside(coord) && options.canWaitOn(coord))
      .sort((a, b) => targetDistance(a) - targetDistance(b) || hexKey(a).localeCompare(hexKey(b)))[0];
    if (shore) return { ...shore };
    const next: HexCoord[] = [];
    for (const current of layer) {
      for (const neighbor of neighborsOf(map, current)) {
        const key = hexKey(neighbor);
        const tile = map.tiles[key];
        if (seen.has(key) || !tile || !options.canEnter(key, tile)) continue;
        if (getMovementStepCostFor(params, map, current, neighbor) === Infinity) continue;
        seen.add(key);
        next.push(neighbor);
      }
    }
    layer = next;
  }
  return null;
}

/** Test the assigned hull against the charted sea lane and its own passage rules. */
export function transportCrossingTurns(
  map: GameMap,
  ship: Pick<Unit, 'type' | 'owner' | 'position'>,
  crossing: RegionCrossing,
  completedTechs: readonly string[],
  deniedOwnerIds: ReadonlySet<string>,
  passengerAboard = false,
): number {
  const options = { unit: ship, completedTechs, deniedOwnerIds };
  const berths = (shore: HexCoord) => neighborsOf(map, shore).filter(coord => {
    const tile = map.tiles[hexKey(coord)];
    return tile && Number.isFinite(getMovementCostForUnitInContext(ship, tile.terrain, options))
      && (!tile.owner || !deniedOwnerIds.has(tile.owner));
  });
  const approachBerths = passengerAboard ? [ship.position] : berths(crossing.embarkTile);
  const landingBerths = berths(crossing.disembarkTile);
  let best = Number.POSITIVE_INFINITY;
  for (const approach of approachBerths) {
    const toBerth = passengerAboard ? [ship.position] : findPath(ship.position, approach, map, 'naval', options);
    if (!toBerth) continue;
    for (const landing of landingBerths) {
      const across = findPath(approach, landing, map, 'naval', options);
      if (across) best = Math.min(best, toBerth.length + across.length - 2);
    }
  }
  return Math.ceil(best / UNIT_DEFINITIONS[ship.type].movementPoints);
}

// A prepared expedition should produce action on the scale of a short campaign operation.
// The existing objective score already screens out distant new wars before force assignment.
const MAX_AMPHIBIOUS_WAR_TRAVEL_TURNS = 12;

/**
 * #1866: a war the civ's own personality wants (`personality-war`) is worth a real trip, as far as any other war
 * reaches. The objective score treats the trip linearly up to this reach (`scoreObjectiveCandidate`).
 */
export const PERSONALITY_WAR_MAX_TRAVEL_TURNS = MAX_AMPHIBIOUS_WAR_TRAVEL_TURNS;

/**
 * #1934: a distant war needs a warning first. A rival that refused or ignored this civ's tribute demand
 * (`refused-tribute`, see `getTributeDemandStanding`) may be fought this far away: in lh-standard-large a one-city
 * rival sat 25-26 turns from the two AIs that wanted to fight it. The objective score treats the trip linearly up to
 * this reach and the declaration gate accepts an expedition up to the same reach, so the planner never prepares a war
 * the gate then refuses.
 */
export const REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS = 32;

/**
 * The reasons a war reaches `REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS`: the rival spurned a tribute demand, or (#1934) the
 * civ overmatches it by the margin a demand needs in an era before any demand can be made, so no warning can be given.
 */
const WARNED_WAR_REASONS: readonly AIPlanReason[] = ['refused-tribute', 'overmatched-rival'];

export function isWarnedWar(reasons: readonly AIPlanReason[]): boolean {
  return reasons.some(reason => WARNED_WAR_REASONS.includes(reason));
}

export function getWarTravelTurnLimit(plan: Pick<AIStrategicPlan, 'reasonCodes'>): number {
  return isWarnedWar(plan.reasonCodes)
    ? REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS
    : MAX_AMPHIBIOUS_WAR_TRAVEL_TURNS;
}

export function hasReadyAmphibiousCapture(
  state: GameState,
  map: GameMap,
  plan: AIStrategicPlan,
  targetOwner: string,
  crossing: RegionCrossing,
): boolean {
  if (plan.target.kind !== 'city') return false;
  const destination = plan.target.lastKnownPosition;
  const travelLimit = getWarTravelTurnLimit(plan);
  const completedTechs = requireMajorCiv(state.civilizations, plan.actorId, 'hasReadyAmphibiousCapture').techState.completed;
  const units = [...new Set(plan.assignedUnitIds)].map(id => state.units[id])
    .filter((unit): unit is Unit => !!unit && unit.owner === plan.actorId && unit.health > 0);
  const troops = units.filter(unit => (UNIT_DEFINITIONS[unit.type].domain ?? 'land') === 'land');
  const deniedAfterDeclaration = (unit: Unit) => {
    const denied = new Set(getDeniedTerritoryOwners(state, unit));
    denied.delete(targetOwner);
    return denied;
  };
  const landTurns = (unit: Unit, from: HexCoord, to: HexCoord) => {
    const path = findPath(from, to, map, 'land', { unit, completedTechs, deniedOwnerIds: deniedAfterDeclaration(unit) });
    if (!path) return Number.POSITIVE_INFINITY;
    let turns = 0;
    let remaining = 0;
    const moves = UNIT_DEFINITIONS[unit.type].movementPoints;
    for (let i = 1; i < path.length; i++) {
      const cost = getMovementStepCost(unit, map, requireIndex(path, i - 1), requireIndex(path, i), { completedTechs });
      if (cost > moves) return Number.POSITIVE_INFINITY;
      if (cost > remaining) {
        turns += 1;
        remaining = moves;
      }
      remaining -= cost;
    }
    return turns;
  };
  const landRoles = { ...plan.requiredRoles };
  delete landRoles.transport;
  const canCapture = (force: Unit[]) => canAmphibiousForceAct(plan, force);

  const onFoot = troops.filter(unit => !unit.transportId
    && landTurns(unit, unit.position, destination) <= travelLimit);
  if (canCapture(onFoot)) return true;
  const needsShipping = troops.filter(unit => !onFoot.includes(unit));
  const transports = units.filter(unit => getTransportCapacity(unit) > 0);
  if (transports.length === 0) return false;

  const missingRolesFor = (force: Unit[]): string[] => {
    const capabilities = countAIStrategicRoleCapabilities(force, landRoles);
    return Object.entries(landRoles)
      .filter(([role, count]) => (capabilities[role as keyof typeof capabilities] ?? 0) < (count))
      .map(([role]) => role);
  };

  // Combine capacity across all assigned transports, allowing partially-loaded ships to take extra
  // troops and choosing a fitting subset when more troops are eligible than cargo slots (#1902).
  const combinedForce: Unit[] = [...onFoot];
  const allocatedIds = new Set<string>(onFoot.map(unit => unit.id));

  for (const ship of transports) {
    const aboard = needsShipping.filter(unit => unit.transportId === ship.id
      && ship.cargoUnitIds?.includes(unit.id));
    const directSailTurns = transportCrossingTurns(
      map, ship, crossing, completedTechs, deniedAfterDeclaration(ship), aboard.length > 0,
    );
    if (aboard.length > 0 && directSailTurns <= travelLimit) {
      const readyAboard = aboard.filter(unit =>
        directSailTurns + landTurns(unit, crossing.disembarkTile, destination) <= travelLimit);
      // If this ship's already-boarded force plus current force suffices, no extra pickup detour needed.
      if (canCapture([...combinedForce, ...readyAboard])) return true;
    }

    const remaining = getTransportCapacity(ship) - getTransportCargoUsed(state, ship.id);
    const pickupSailTurns = remaining > 0
      ? transportCrossingTurns(map, ship, crossing, completedTechs, deniedAfterDeclaration(ship), false)
      : Number.POSITIVE_INFINITY;

    const shipReadyAboard = directSailTurns <= travelLimit
      ? aboard.filter(unit => directSailTurns + landTurns(unit, crossing.disembarkTile, destination) <= travelLimit)
      : [];
    const shipDetourAboard = pickupSailTurns <= travelLimit
      ? aboard.filter(unit => pickupSailTurns + landTurns(unit, crossing.disembarkTile, destination) <= travelLimit)
      : [];

    let freeSlots = remaining;
    const picked: Unit[] = [];
    if (freeSlots > 0 && pickupSailTurns <= travelLimit) {
      const candidates = needsShipping
        .filter(unit => !unit.transportId
          && !allocatedIds.has(unit.id)
          && isLandUnitCompatibleWithShip(unit, ship)
          && getUnitCargoSize(unit) <= freeSlots
          && landTurns(unit, unit.position, crossing.embarkTile) + 1 + pickupSailTurns
            + landTurns(unit, crossing.disembarkTile, destination) <= travelLimit)
        .sort((a, b) =>
          Number(canUnitOccupyCity(b)) - Number(canUnitOccupyCity(a))
          || getUnitCargoSize(a) - getUnitCargoSize(b)
          || a.id.localeCompare(b.id));

      // First greedily pick troops that satisfy still-missing roles, then fill any remaining room.
      const provisional = [...combinedForce, ...shipDetourAboard];
      for (const candidate of candidates) {
        const size = getUnitCargoSize(candidate);
        if (size > freeSlots) continue;
        const missingBefore = missingRolesFor(provisional).length;
        const missingAfter = missingRolesFor([...provisional, candidate]).length;
        const addsCapturer = !provisional.some(canUnitOccupyCity) && canUnitOccupyCity(candidate);
        if (missingAfter < missingBefore || addsCapturer) {
          picked.push(candidate);
          provisional.push(candidate);
          freeSlots -= size;
        }
      }
      for (const candidate of candidates) {
        if (picked.includes(candidate)) continue;
        const size = getUnitCargoSize(candidate);
        if (size > freeSlots) continue;
        picked.push(candidate);
        freeSlots -= size;
      }
    }

    const shipContribution = picked.length > 0
      ? [...shipDetourAboard, ...picked]
      : shipReadyAboard;
    for (const unit of shipContribution) {
      if (!allocatedIds.has(unit.id)) {
        allocatedIds.add(unit.id);
        combinedForce.push(unit);
      }
    }
    if (canCapture(combinedForce)) return true;
  }
  return canCapture(combinedForce);
}

/**
 * Whether these land units can carry out the plan on their own: every land role the plan requires (the transport
 * role excluded) and, for a capture, at least one unit that can occupy a city. The declaration gate and the
 * transport's choice between sailing and collecting more passengers (`getRendezvousGoal`) both ask this, so they
 * agree. #1866: only a capture needs an occupier; an expedition or a settler can never be one, so requiring it of
 * every plan kept a loaded transport going back for passengers its plan did not need.
 */
export function canAmphibiousForceAct(plan: AIStrategicPlan, force: readonly Unit[]): boolean {
  const landRoles = { ...plan.requiredRoles };
  delete landRoles.transport;
  const capabilities = countAIStrategicRoleCapabilities([...force], landRoles);
  return (plan.objective !== 'capture' || force.some(canUnitOccupyCity)) && Object.entries(landRoles)
    .every(([role, count]) => (capabilities[role as keyof typeof capabilities] ?? 0) >= (count));
}
