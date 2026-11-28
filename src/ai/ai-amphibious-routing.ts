/**
 * #1066 -- see docs/superpowers/specs/2026-09-13-issue-1066-amphibious-objective-routing-design.md
 * for the full design rationale (this is an application of Hierarchical
 * Pathfinding A*'s cluster/portal abstraction, reusing this codebase's
 * existing `tile.regionKey` landmass partition as the cluster layer).
 */
import type { AIStrategicPlan, GameMap, GameState, HexCoord, Unit } from '@/core/types';
import { getWrappedHexNeighbors, hexKey, hexNeighbors } from '@/systems/hex-utils';
import { getMovementCostForUnit, getMovementCostForUnitInContext, getMovementStepCost } from '@/systems/unit-movement-cost';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { findPath } from '@/systems/unit-pathfinding';
import { canUnitOccupyCity } from '@/systems/city-capture-system';
import { getDeniedTerritoryOwners } from '@/systems/territorial-access';
import {
  getTransportCapacity, getTransportCargoUsed, getUnitCargoSize, isLandUnitCompatibleWithShip,
} from '@/systems/transport-system';
import { countAIStrategicRoleCapabilities } from './ai-unit-roles';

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
  return map.wrapsHorizontally ? getWrappedHexNeighbors(coord, map.width) : hexNeighbors(coord);
}

interface QueueEntry {
  coord: HexCoord;
  embarkTile: HexCoord;
  distance: number;
}

/**
 * From every coastal tile belonging to `originRegionKeys`, BFS outward across
 * naval-passable tiles only, recording the shortest sea leg to each landing
 * in another region. The caller compares the complete trips to its objective. Deterministic: seeds and frontier
 * expansions are both processed in `hexKey` sort order, so the result never
 * depends on `map.tiles`' object key iteration order.
 */
export function findRegionCrossings(
  map: GameMap,
  originRegionKeys: ReadonlySet<string>,
): Map<string, RegionCrossing[]> {
  const crossings = new Map<string, RegionCrossing[]>();
  const recordedLandfalls = new Set<string>();
  if (originRegionKeys.size === 0) return crossings;

  const visited = new Set<string>();
  const queue: QueueEntry[] = [];

  const seedKeys = Object.keys(map.tiles)
    .filter(key => {
      const regionKey = map.tiles[key]!.regionKey;
      return regionKey !== undefined && originRegionKeys.has(regionKey);
    })
    .sort();

  for (const key of seedKeys) {
    const landCoord = map.tiles[key]!.coord;
    const waterNeighbors = neighborsOf(map, landCoord)
      .filter(neighbor => {
        const neighborTile = map.tiles[hexKey(neighbor)];
        return neighborTile !== undefined && isNavalPassable(neighborTile.terrain);
      })
      .sort((a, b) => hexKey(a).localeCompare(hexKey(b)));
    for (const water of waterNeighbors) {
      const waterKey = hexKey(water);
      if (visited.has(waterKey)) continue;
      visited.add(waterKey);
      queue.push({ coord: water, embarkTile: landCoord, distance: 1 });
    }
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;

    const neighbors = neighborsOf(map, current.coord)
      .sort((a, b) => hexKey(a).localeCompare(hexKey(b)));
    for (const neighbor of neighbors) {
      const neighborKey = hexKey(neighbor);
      const neighborTile = map.tiles[neighborKey];
      if (!neighborTile) continue;

      if (isNavalPassable(neighborTile.terrain)) {
        if (visited.has(neighborKey)) continue;
        visited.add(neighborKey);
        queue.push({ coord: neighbor, embarkTile: current.embarkTile, distance: current.distance + 1 });
        continue;
      }

      const targetRegionKey = neighborTile.regionKey;
      if (!targetRegionKey || originRegionKeys.has(targetRegionKey)) continue;
      const key = hexKey(neighbor);
      if (recordedLandfalls.has(key)) continue;
      recordedLandfalls.add(key);
      const landfalls = crossings.get(targetRegionKey) ?? [];
      landfalls.push({
        targetRegionKey,
        embarkTile: current.embarkTile,
        disembarkTile: neighbor,
        navalDistance: current.distance,
      });
      crossings.set(targetRegionKey, landfalls);
    }
  }

  return crossings;
}

/** Test the assigned hull against the charted sea lane and its own passage rules. */
export function transportCrossingTurns(
  map: GameMap,
  ship: Unit,
  crossing: RegionCrossing,
  completedTechs: string[],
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

export function hasReadyAmphibiousCapture(
  state: GameState,
  map: GameMap,
  plan: AIStrategicPlan,
  targetOwner: string,
  crossing: RegionCrossing,
): boolean {
  if (plan.target.kind !== 'city') return false;
  const destination = plan.target.lastKnownPosition;
  const completedTechs = state.civilizations[plan.actorId]!.techState.completed;
  const units = [...new Set(plan.assignedUnitIds)].map(id => state.units[id])
    .filter((unit): unit is Unit => Boolean(unit) && unit.owner === plan.actorId && unit.health > 0);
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
      const cost = getMovementStepCost(unit, map, path[i - 1]!, path[i]!, { completedTechs });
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
  const canCapture = (force: Unit[]) => {
    const capabilities = countAIStrategicRoleCapabilities(force, landRoles);
    return force.some(canUnitOccupyCity) && Object.entries(landRoles)
      .every(([role, count]) => (capabilities[role as keyof typeof capabilities] ?? 0) >= (count ?? 0));
  };

  const onFoot = troops.filter(unit => !unit.transportId
    && landTurns(unit, unit.position, destination) <= MAX_AMPHIBIOUS_WAR_TRAVEL_TURNS);
  if (canCapture(onFoot)) return true;
  const needsShipping = troops.filter(unit => !onFoot.includes(unit));
  return units.some(ship => {
    if (getTransportCapacity(ship) <= 0) return false;
    const aboard = needsShipping.filter(unit => unit.transportId === ship.id
      && ship.cargoUnitIds?.includes(unit.id));
    const sailTurns = transportCrossingTurns(map, ship, crossing, completedTechs, deniedAfterDeclaration(ship), aboard.length > 0);
    if (sailTurns > MAX_AMPHIBIOUS_WAR_TRAVEL_TURNS) return false;
    const eligible = needsShipping.filter(unit => !unit.transportId && isLandUnitCompatibleWithShip(unit, ship)
      && landTurns(unit, unit.position, crossing.embarkTile) + 1 + sailTurns
        + landTurns(unit, crossing.disembarkTile, destination) <= MAX_AMPHIBIOUS_WAR_TRAVEL_TURNS);
    const remaining = getTransportCapacity(ship) - getTransportCargoUsed(state, ship.id);
    const force = [...onFoot, ...aboard.filter(unit => sailTurns + landTurns(unit, crossing.disembarkTile, destination)
      <= MAX_AMPHIBIOUS_WAR_TRAVEL_TURNS)];
    // An already-loaded group can sail now. Extra troops must fit and rendezvous at the departure shore.
    if (canCapture(force)) return true;
    if (aboard.length > 0) return false;
    return eligible.reduce((sum, unit) => sum + getUnitCargoSize(unit), 0) <= remaining
      && canCapture([...force, ...eligible]);
  });
}
