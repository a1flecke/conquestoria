import { requireIndex } from '@/kernel/record-entry';
import type { EventBus } from '@/kernel/event-bus';
import type { GameMap, GameState, HexCoord, Unit } from '@/core/types';
import { canFoundCityAt } from '@/domain/cities';
import { isCityCenterTerrain } from '@/domain/world';
import { getVisibility } from '@/domain/visibility';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { findPath, getDeniedTerritoryOwners, getUnloadDestinations } from '@/domain/units';
import { createOperationalRouting, knownBlockedHexKeys } from './ai-operational-routing';
import { dispatchEngineDisembark, dispatchEngineFoundCity, dispatchEngineMove } from '@/engine/commands';
import { getCivilizationLiveness, requireMajorCiv } from '@/domain/civs';
import { sameCoord } from '@/kernel/compare';

function planningMap(state: GameState, civId: string, settler: Unit): GameMap {
  const visibility = requireMajorCiv(state.civilizations, civId, 'planningMap').visibility;
  const tiles = Object.fromEntries(Object.entries(state.map.tiles).filter(([key, tile]) =>
    key === hexKey(settler.position) || getVisibility(visibility, tile.coord) === 'visible'));
  return { ...state.map, tiles };
}

function visibleFoundingSites(state: GameState, civId: string, settler: Unit): HexCoord[] {
  const map = planningMap(state, civId, settler);
  return Object.values(map.tiles)
    .filter(tile => !sameCoord(tile.coord, settler.position) && canFoundCityAt(state, tile.coord))
    .map(tile => tile.coord)
    .sort((left, right) => hexKey(left).localeCompare(hexKey(right)));
}

function visibleEscapeSites(state: GameState, civId: string, settler: Unit): HexCoord[] {
  const map = planningMap(state, civId, settler);
  const visibility = requireMajorCiv(state.civilizations, civId, 'visibleEscapeSites').visibility;
  const cities = Object.values(state.cities).filter(city =>
    getVisibility(visibility, city.position) !== 'unexplored');
  const minCityDist = (coord: HexCoord): number => (
    cities.length === 0
      ? Number.POSITIVE_INFINITY
      // straight-line: city spacing, a property of the site and not a route to it
      : Math.min(...cities.map(city => mapDistance(state.map, coord, city.position)))
  );
  const currentMinDist = minCityDist(settler.position);
  return Object.values(map.tiles)
    .filter(tile =>
      !sameCoord(tile.coord, settler.position)
      && isCityCenterTerrain(tile.terrain)
      && minCityDist(tile.coord) > currentMinDist)
    // straight-line: ranks founding sites by spacing; the caller keeps the first with a path
    .sort((left, right) =>
      minCityDist(right.coord) - minCityDist(left.coord)
      || hexKey(left.coord).localeCompare(hexKey(right.coord)))
    .map(tile => tile.coord);
}

function processEmbarkedSettler(state: GameState, civId: string, settler: Unit, bus: EventBus): GameState {
  if (!settler.transportId) return state;
  const visibility = requireMajorCiv(state.civilizations, civId, 'processEmbarkedSettler').visibility;
  const destinations = getUnloadDestinations(state, settler.transportId, settler.id)
    .filter(destination => getVisibility(visibility, destination) === 'visible')
    .sort((left, right) => hexKey(left).localeCompare(hexKey(right)));
  const destination = destinations[0];
  if (!destination) return state;
  const unloaded = dispatchEngineDisembark(state, {
    actor: { kind: 'ai', civId },
    transportId: settler.transportId,
    unitId: settler.id,
    to: destination,
    bus,
  });
  return unloaded.ok ? unloaded.state : state;
}

/**
 * Gives a cityless AI one fog-bounded rebuilding action before its regular
 * strategic plan. It reads only currently visible terrain to select routes;
 * canonical founding, unloading, and movement helpers still validate the
 * real state when the action executes.
 */
export function processAIResettlement(
  state: GameState,
  civId: string,
  bus: EventBus,
): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated || civ.isHuman || getCivilizationLiveness(state, civId).reason !== 'settler') {
    return state;
  }

  const settlers = Object.values(state.units)
    .filter(unit => unit.owner === civId
      && unit.type === 'settler'
      && Number.isFinite(unit.health)
      && unit.health > 0
      && !unit.hasActed
      && unit.movementPointsLeft > 0)
    .sort((left, right) => left.id.localeCompare(right.id));
  const settler = settlers[0];
  if (!settler) return state;

  if (settler.transportId) return processEmbarkedSettler(state, civId, settler, bus);
  if (canFoundCityAt(state, settler.position)) {
    const founded = dispatchEngineFoundCity(state, {
      actor: { kind: 'ai', civId },
      settlerId: settler.id,
      bus,
    });
    return founded.ok ? founded.state : state;
  }

  const map = planningMap(state, civId, settler);
  const deniedOwnerIds = getDeniedTerritoryOwners(state, settler);
  const legalCandidates = visibleFoundingSites(state, civId, settler);
  const blockedHexKeys = knownBlockedHexKeys(state, settler, createOperationalRouting()).keys;
  const pathOptions = { unit: settler, completedTechs: civ.techState.completed, deniedOwnerIds, blockedHexKeys };
  const legalPath = legalCandidates
    .map(destination => ({ destination, path: findPath(settler.position, destination, map, 'land', pathOptions) }))
    .filter((candidate): candidate is { destination: HexCoord; path: HexCoord[] } =>
      candidate.path !== null && candidate.path.length > 1 && !blockedHexKeys.has(hexKey(candidate.destination)))
    .sort((left, right) => left.path.length - right.path.length
      || hexKey(left.destination).localeCompare(hexKey(right.destination)))[0];
  // If every visible tile is within 3 hexes of existing cities, walk away from them to escape the exclusion zone (#1902).
  const path = legalPath ?? visibleEscapeSites(state, civId, settler)
    .map(destination => ({ destination, path: findPath(settler.position, destination, map, 'land', pathOptions) }))
    .find((candidate): candidate is { destination: HexCoord; path: HexCoord[] } =>
      candidate.path !== null && candidate.path.length > 1 && !blockedHexKeys.has(hexKey(candidate.destination)));
  if (!path) return state;

  const movement = dispatchEngineMove(state, {
    actor: { kind: 'ai', civId },
    unitId: settler.id,
    to: requireIndex(path.path, 1),
    bus,
  });
  if (!movement.ok) return state;
  const movedState = movement.state;
  const movedSettler = movedState.units[settler.id];
  if (movedSettler && !movedSettler.hasActed && movedSettler.movementPointsLeft > 0 && canFoundCityAt(movedState, movedSettler.position)) {
    const founded = dispatchEngineFoundCity(movedState, {
      actor: { kind: 'ai', civId },
      settlerId: movedSettler.id,
      bus,
    });
    return founded.ok ? founded.state : movedState;
  }
  return movedState;
}
