import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapDistance, mapHexesInRange } from '@/kernel/hex-utils';
import { getBlockingMapEntityKeysForOwner } from './movement-legality.queries';
import { buildUnitOccupancy, getUnitIdsAtCoord } from './occupancy.queries';
import { findLegalSpawnTile, findSpyReturnTile } from './spawn-placement.queries';

/**
 * #1698: is `unit` on a tile it may not hold, although it never moved there? That happens when ownership changes
 * around it: a city it stood in changed hands, or the units it was stacked with did. The tile then holds a map
 * entity that blocks the unit's owner (`getBlockingMapEntityKeysForOwner`) or another owner's unit. Terrain is
 * not judged here (a ship in its own port is legal on land; `isUnitOnEnterableTerrain` owns that). Cargo and
 * based aircraft are not map occupants and are never stranded.
 */
export function isUnitStranded(state: GameState, unit: Pick<Unit, 'id' | 'owner' | 'position' | 'transportId' | 'airBase'>): boolean {
  if (unit.transportId || unit.airBase) return false;
  if (getBlockingMapEntityKeysForOwner(state, unit.owner).has(hexKey(unit.position))) return true;
  const occupancy = buildUnitOccupancy(state.units);
  return getUnitIdsAtCoord(occupancy, unit.position)
    .some(id => id !== unit.id && occupancy.ownersByUnitId[id] !== unit.owner);
}

/** How far a stranded unit looks for a tile before it is sent home. */
const STRANDED_UNIT_EXIT_RADIUS = 3;

/**
 * Where a stranded unit (see `isUnitStranded`) steps to: the nearest tile within `STRANDED_UNIT_EXIT_RADIUS` of
 * `origin` it may legally stand on (friendly stacking allowed; nearest first, ties by tile key), else its own home
 * city or a neighbour of it. `null` when there is nowhere legal, in which case the unit stays and nothing is
 * deleted. The one rule for every path that changes who owns a city or a unit in place.
 */
export function findStrandedUnitExit(
  state: GameState,
  unit: Pick<Unit, 'owner' | 'type'>,
  origin: HexCoord,
  homePosition: HexCoord | undefined,
): HexCoord | null {
  const map = state.map;
  const originKey = hexKey(origin);
  const ring = mapHexesInRange(map, origin, STRANDED_UNIT_EXIT_RADIUS)
    .filter(coord => hexKey(coord) !== originKey)
    .sort((a, b) => mapDistance(map, origin, a) - mapDistance(map, origin, b) || hexKey(a).localeCompare(hexKey(b)));
  const query = { ownerId: unit.owner, unitType: unit.type, stacking: 'same-owner' as const };
  return findLegalSpawnTile(state, query, ring)
    ?? (homePosition ? findSpyReturnTile(state, unit.owner, unit.type, homePosition) : null);
}
