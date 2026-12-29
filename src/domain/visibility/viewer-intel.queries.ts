import type { GameState, Unit } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import { mapTileCoordKeys, mapTileKeys } from '@/domain/world';
import { hexKey } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import { projectUnitForPlayer } from './apparent-units.queries';
import { getVisibility } from './visibility-map.queries';

function hasVisibleCoord(state: GameState, viewerCivId: string, coord: HexCoord): boolean {
  const visibility = state.civilizations[viewerCivId]?.visibility;
  return visibility ? getVisibility(visibility, coord) === 'visible' : false;
}

function hasContactMemory(state: GameState, viewerCivId: string, targetCivId: string): boolean {
  if (viewerCivId === targetCivId) return true;

  const viewer = state.civilizations[viewerCivId];
  const target = state.civilizations[targetCivId];
  if (!viewer || !target) return false;
  if (viewer.knownCivilizations?.includes(targetCivId)) return true;
  if (target.knownCivilizations?.includes(viewerCivId)) return true;
  if (target.breakaway?.originOwnerId === viewerCivId) return true;
  if (viewer.breakaway?.originOwnerId === targetCivId) return true;
  if (viewer.diplomacy.atWarWith.includes(targetCivId) || target.diplomacy.atWarWith.includes(viewerCivId)) return true;
  return viewer.diplomacy.treaties.some(t => t.civA === targetCivId || t.civB === targetCivId);
}

/**
 * Every owner with at least one owned tile the viewer can see right now: the answer to `hasCurrentVisibleEvidence`'s
 * territory clause for all targets from one walk of the map (#1934).
 */
export function getOwnersWithVisibleTerritory(state: GameState, viewerCivId: string): Set<string> {
  const owners = new Set<string>();
  const visibilityTiles = state.civilizations[viewerCivId]?.visibility.tiles;
  if (!visibilityTiles) return owners;
  const tiles = state.map.tiles;
  const keys = mapTileKeys(tiles);
  const coordKey = mapTileCoordKeys(tiles);
  for (let index = 0; index < keys.length; index++) {
    const key = requireIndex(keys, index);
    const tile = requireIndex(tiles, key);
    // `hasVisibleCoord(state, viewerCivId, tile.coord)`, keyed through the round's saved coordinate keys.
    if (tile.owner && !owners.has(tile.owner) && visibilityTiles[coordKey(index, key, tile)] === 'visible') {
      owners.add(tile.owner);
    }
  }
  return owners;
}

/**
 * Whether the viewer sees a city, a unit or territory of the target right now. A caller asking about many targets
 * for one viewer passes `visibleTerritoryOwners` (`getOwnersWithVisibleTerritory`, evaluated at most once) so the
 * territory clause does not walk the whole map per target.
 */
export function hasCurrentVisibleEvidence(
  state: GameState,
  viewerCivId: string,
  targetCivId: string,
  visibleTerritoryOwners?: () => ReadonlySet<string>,
): boolean {
  const target = state.civilizations[targetCivId];
  if (!target) return false;

  for (const cityId of target.cities) {
    const city = state.cities[cityId];
    if (!city) continue;
    if (hasVisibleCoord(state, viewerCivId, city.position)) return true;
    if (city.ownedTiles.some(coord => hasVisibleCoord(state, viewerCivId, coord))) return true;
  }

  for (const unitId of target.units) {
    const unit = state.units[unitId];
    if (unit && getObservedUnitForViewer(state, viewerCivId, unit)?.owner === targetCivId) return true;
  }

  if (visibleTerritoryOwners) return visibleTerritoryOwners().has(targetCivId);
  return Object.values(state.map.tiles).some(tile =>
    tile.owner === targetCivId && hasVisibleCoord(state, viewerCivId, tile.coord),
  );
}

export function shouldListMajorCivForViewer(
  state: GameState,
  viewerCivId: string,
  targetCivId: string,
  visibleTerritoryOwners?: () => ReadonlySet<string>,
): boolean {
  return hasContactMemory(state, viewerCivId, targetCivId)
    || hasCurrentVisibleEvidence(state, viewerCivId, targetCivId, visibleTerritoryOwners);
}

export function canInspectCityForViewer(
  state: GameState,
  viewerCivId: string,
  cityId: string,
): boolean {
  const city = state.cities[cityId];
  if (!city) return false;
  return city.owner === viewerCivId || hasVisibleCoord(state, viewerCivId, city.position);
}

export function canInspectUnitForViewer(
  state: GameState,
  viewerCivId: string,
  unitId: string,
): boolean {
  const unit = state.units[unitId];
  if (!unit) return false;
  return unit.owner === viewerCivId || hasVisibleCoord(state, viewerCivId, unit.position);
}

/** A map observation requires sight of the hex and the unit's apparent identity on that hex. */
export function getObservedUnitForViewer(state: GameState, viewerId: string, unit: Unit): Unit | undefined {
  if (!canInspectUnitForViewer(state, viewerId, unit.id)) return undefined;
  return projectUnitForPlayer(unit, state, viewerId);
}

export function canInspectTileOwnerForViewer(
  state: GameState,
  viewerCivId: string,
  coord: HexCoord,
): boolean {
  const tile = state.map.tiles[hexKey(coord)];
  if (!tile?.owner) return false;
  return tile.owner === viewerCivId || hasVisibleCoord(state, viewerCivId, coord);
}
