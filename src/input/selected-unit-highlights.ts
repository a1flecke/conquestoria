import type { GameState, HexCoord, WorkerActionType } from '@/core/types';
import type { HexHighlight } from '@/renderer/render-loop';
import { getAttackTargets, type AttackTarget } from '@/systems/attack-targeting';
import { getVisibility } from '@/systems/fog-of-war';
import { hexDistance, hexKey, mapDistance, wrappedHexDistance } from '@/systems/hex-utils';
import { getAvailableWorkerActions, getKnownTileResourceForWorkerAction } from '@/systems/improvement-system';
import { getMovementRangeDetails } from '@/systems/unit-movement-queries';
import {
  getLandUnitWaterRecovery,
  NO_LAND_UNIT_WATER_RECOVERY,
  type LandUnitWaterRecovery,
} from '@/systems/unit-water-recovery';
import { canLoadUnitOntoTransport, getEmbarkedAssaultTargets } from '@/systems/transport-system';
import { resolveCityInteraction } from '@/systems/city-interaction';
import { getShoreSupplyCapability } from '@/systems/supply-participation';
import { LAND_SUPPLY_RADII } from '@/systems/supply-sources';
import { getFortificationPlacement, getFortificationTier } from '@/systems/fortification-system';
import { mapHexesInRange } from '@/systems/hex-utils';

export interface SelectedUnitHighlightResult {
  movementRange: HexCoord[];
  zocLimitedRange: HexCoord[];
  attackTargets: AttackTarget[];
  highlights: HexHighlight[];
  waterRecovery: LandUnitWaterRecovery;
}

/** Pick a framing destination from the same viewer-scoped cues shown on the map. */
export function getNearestMoveDestination(
  map: GameState['map'],
  from: HexCoord,
  highlights: readonly HexHighlight[],
): HexCoord | undefined {
  let nearest: HexCoord | undefined;
  let shortestDistance = Infinity;
  for (const { coord, type } of highlights) {
    if (type !== 'move' && type !== 'water-recovery' && type !== 'zoc-limited') continue;
    const distance = mapDistance(map, from, coord);
    if (distance < shortestDistance) {
      nearest = coord;
      shortestDistance = distance;
    }
  }
  return nearest;
}

const WORKER_ACTIONS: WorkerActionType[] = ['farm', 'mine', 'lumber_camp', 'watermill', 'drain_swamp', 'restore_land'];

function isCityTile(state: GameState, coord: HexCoord): boolean {
  const key = hexKey(coord);
  return Object.values(state.cities).some(city => hexKey(city.position) === key);
}

function isPlausibleWorkerActionTile(
  state: GameState,
  coord: HexCoord,
  completedTechs: string[],
): boolean {
  const tile = state.map.tiles[hexKey(coord)];
  if (!tile) return false;
  const knownResource = getKnownTileResourceForWorkerAction(tile, completedTechs);
  return getAvailableWorkerActions(tile, completedTechs, undefined, { isCityTile: isCityTile(state, coord), knownResource, currentTurn: state.turn })
    .some(action => WORKER_ACTIONS.includes(action));
}

function buildWorkerGuidanceHighlights(
  state: GameState,
  unitId: string,
  movementRange: HexCoord[],
): HexHighlight[] {
  const unit = state.units[unitId];
  if (!unit || unit.type !== 'worker') return [];

  const visibility = state.civilizations[state.currentPlayer]?.visibility;
  const completedTechs = state.civilizations[unit.owner]?.techState.completed ?? [];
  const coords = [unit.position, ...movementRange];
  const seenKeys = new Set<string>();
  const highlights: HexHighlight[] = [];

  for (const coord of coords) {
    const key = hexKey(coord);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const tile = state.map.tiles[key];
    if (!tile) continue;
    if (visibility && getVisibility(visibility, coord) === 'unexplored') continue;

    const knownResource = getKnownTileResourceForWorkerAction(tile, completedTechs);
    const options = { isCityTile: isCityTile(state, coord), knownResource, currentTurn: state.turn };
    const availableActions = getAvailableWorkerActions(tile, completedTechs, unit.owner, options);
    if (availableActions.length > 0) {
      highlights.push({ coord, type: 'worker-buildable' });
    } else if (tile.owner === unit.owner) {
      highlights.push({ coord, type: 'worker-owned-blocked' });
    } else if (isPlausibleWorkerActionTile(state, coord, completedTechs)) {
      highlights.push({ coord, type: 'worker-foreign-blocked' });
    }
  }

  return highlights;
}

/** True when the resolver has any legal action for this unit against this city. */
function cityOffersAnAction(state: GameState, unit: GameState['units'][string], cityId: string): boolean {
  const city = state.cities[cityId];
  return city !== undefined && resolveCityInteraction(state, unit, city).available.length > 0;
}

function isPreviewableMoveDestination(state: GameState, from: HexCoord, to: HexCoord): boolean {
  const visibility = state.civilizations[state.currentPlayer]?.visibility;
  if (!visibility || getVisibility(visibility, to) !== 'unexplored') return true;
  const distance = state.map.wrapsHorizontally
    ? wrappedHexDistance(from, to, state.map.width)
    : hexDistance(from, to);
  return distance === 1;
}

export function buildSelectedUnitHighlights(state: GameState, unitId: string): SelectedUnitHighlightResult {
  const unit = state.units[unitId];
  if (!unit || unit.owner !== state.currentPlayer) {
    return {
      movementRange: [],
      zocLimitedRange: [],
      attackTargets: [],
      highlights: [],
      waterRecovery: NO_LAND_UNIT_WATER_RECOVERY,
    };
  }
  if (unit.committedToRouteId) {
    return {
      movementRange: [],
      zocLimitedRange: [],
      attackTargets: [],
      highlights: [],
      waterRecovery: NO_LAND_UNIT_WATER_RECOVERY,
    };
  }

  const detailedRange = getMovementRangeDetails(state, unitId);
  const movementRange = detailedRange.reachable
    .filter(coord => isPreviewableMoveDestination(state, unit.position, coord));
  const zocLimitedRange = detailedRange.zocLimited
    .filter(coord => isPreviewableMoveDestination(state, unit.position, coord));
  // #974: city targets are derived from the single city-action resolver rather than a
  // `domain === 'naval'` guess. That guess was doubly wrong: it highlighted a city for a
  // Frigate whose tap then produced a rejected move (a lie on the map), and it hid the city
  // from every land ranged unit even once they could legitimately bombard it.
  const attackTargets = unit.transportId
    ? getEmbarkedAssaultTargets(state, unitId, { viewerId: state.currentPlayer })
    : getAttackTargets(state, unit, { viewerId: state.currentPlayer })
      .filter(target => target.result.targetType === 'unit'
        || (target.result.targetType === 'city'
          && cityOffersAnAction(state, unit, target.result.cityId)));
  const attackKeys = new Set(attackTargets.map(target => hexKey(target.coord)));
  const nonCombatMovementRange = movementRange
    .filter(coord => !attackKeys.has(hexKey(coord)));
  const waterRecovery = getLandUnitWaterRecovery(
    state,
    unitId,
    nonCombatMovementRange,
  );
  const recoveryKeys = new Set(
    waterRecovery.destinations.map(coord => hexKey(coord)),
  );
  const zocKeys = new Set(zocLimitedRange.map(hexKey));

  const moveHighlights = nonCombatMovementRange.map(coord => ({
    coord,
    type: recoveryKeys.has(hexKey(coord))
      ? 'water-recovery' as const
      : zocKeys.has(hexKey(coord))
        ? 'zoc-limited' as const
      : 'move' as const,
  }));

  const attackHighlights = attackTargets.map(target => ({ coord: target.coord, type: 'attack' as const }));
  const workerHighlights = buildWorkerGuidanceHighlights(state, unitId, movementRange)
    .filter(highlight => !recoveryKeys.has(hexKey(highlight.coord)));
  const supplyProjectionHighlights = buildSupplyProjectionHighlights(state, unit);
  const boardTransportHighlights = buildBoardTransportHighlights(state, unitId);

  return {
    movementRange,
    zocLimitedRange,
    attackTargets,
    highlights: [...moveHighlights, ...boardTransportHighlights, ...attackHighlights, ...workerHighlights, ...supplyProjectionHighlights],
    waterRecovery,
  };
}

export function findBoardableTransportAtHex(
  state: GameState,
  unitId: string,
  coord: HexCoord,
): string | undefined {
  const key = hexKey(coord);
  const candidateIds = Object.values(state.units)
    .filter(candidate => candidate.id !== unitId
      && candidate.owner === state.currentPlayer
      && !candidate.transportId
      && hexKey(candidate.position) === key)
    .map(candidate => candidate.id)
    .sort((a, b) => a.localeCompare(b));
  return candidateIds.find(candidateId => canLoadUnitOntoTransport(state, unitId, candidateId).ok);
}

function buildBoardTransportHighlights(state: GameState, unitId: string): HexHighlight[] {
  const seen = new Set<string>();
  const highlights: HexHighlight[] = [];
  for (const candidate of Object.values(state.units)) {
    if (!canLoadUnitOntoTransport(state, unitId, candidate.id).ok) continue;
    const key = hexKey(candidate.position);
    if (seen.has(key)) continue;
    seen.add(key);
    highlights.push({ coord: candidate.position, type: 'board-transport' });
  }
  return highlights;
}

/**
 * Live projected supply coverage (#544 MR2, contract §12) while a friendly
 * naval logistics-capable unit or a fort-eligible Worker is selected. This
 * codebase is mobile-first/tap-based with no hover/drag concept for ship
 * placement (no `hoveredHex`/drag state exists anywhere in the renderer or
 * controllers) -- selection is the closest analog to "hovering" this
 * codebase already uses for every other preview-before-you-commit surface
 * (movement range, attack targets, water recovery), so that's what this
 * reuses rather than inventing a new interaction. `unit.owner ===
 * state.currentPlayer` is already guaranteed by `buildSelectedUnitHighlights`'s
 * own early-return gate before this is ever called.
 */
function buildSupplyProjectionHighlights(state: GameState, unit: GameState['units'][string]): HexHighlight[] {
  const shoreCapability = getShoreSupplyCapability(unit.type);
  if (shoreCapability) {
    return mapHexesInRange(state.map, unit.position, shoreCapability.projectsLandSupplyRange)
      .filter(coord => Boolean(state.map.tiles[hexKey(coord)]))
      .map(coord => ({ coord, type: 'supply-projected' as const }));
  }

  if (unit.type === 'worker') {
    const placement = getFortificationPlacement(state, unit.owner, unit.position);
    if (placement.ok) {
      const tier = getFortificationTier(state.civilizations[unit.owner]?.techState.completed ?? []);
      return mapHexesInRange(state.map, unit.position, LAND_SUPPLY_RADII[tier.id])
        .filter(coord => Boolean(state.map.tiles[hexKey(coord)]))
        .map(coord => ({ coord, type: 'supply-projected' as const }));
    }
  }

  return [];
}
