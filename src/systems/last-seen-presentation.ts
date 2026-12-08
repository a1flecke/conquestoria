import type {
  City,
  GameState,
  HexCoord,
  HexTile,
  LastSeenHealthBand,
  LastSeenTilePresentation,
  LastSeenUnitPresentation,
} from '@/core/types';
import { applyReconReveals, isFog, updateVisibility, getCivCityVisionBonus } from '@/systems/fog-of-war';
import { isUnitConcealedFrom } from '@/systems/concealment';
import { getActiveNationalProjectsForCiv } from '@/systems/national-project-system';
import { getVisionBonus } from '@/systems/unit-modifier-system';
import { resolveTileHasRail } from '@/systems/road-network';
import { hexKey, parseHexKey, wrapHexCoord } from '@/systems/hex-utils';
import { mapTileCoordKeys, mapTileKeys } from '@/systems/map-tile-keys';
import { canInspectUnitForViewer } from './viewer-intel';
import { getVisibleUnitsForPlayer } from './espionage-stealth';
import { getOwnedUnits } from '@/systems/unit-ownership';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

export function isTrustedObservedLastSeenTile(
  value: unknown,
): value is LastSeenTilePresentation & {
  observedTurn: number;
  source: 'observed';
} {
  if (!isRecord(value) || !isRecord(value.coord)) return false;
  return value.source === 'observed'
    && Number.isFinite(value.observedTurn)
    && Number.isFinite(value.coord.q)
    && Number.isFinite(value.coord.r)
    && typeof value.terrain === 'string'
    && typeof value.elevation === 'string'
    && isNullableString(value.resource)
    && typeof value.improvement === 'string'
    && Number.isFinite(value.improvementTurnsLeft)
    && isNullableString(value.owner)
    && typeof value.hasRiver === 'boolean'
    && isNullableString(value.wonder);
}

function healthBand(health: number): LastSeenHealthBand {
  if (health >= 70) return 'healthy';
  if (health >= 30) return 'damaged';
  return 'critical';
}

function visibleUnitsByTile(
  state: GameState,
  viewerId: string,
): Map<string, LastSeenUnitPresentation[]> {
  const byTile = new Map<string, LastSeenUnitPresentation[]>();
  const viewerFacingUnits = getVisibleUnitsForPlayer(state.units, state, viewerId);
  for (const unit of Object.values(viewerFacingUnits)
    .filter(unit => !unit.transportId)
    .filter(unit => canInspectUnitForViewer(state, viewerId, unit.id))
    .filter(unit => !isUnitConcealedFrom(state, unit, viewerId))) {
    const position = state.map.wrapsHorizontally
      ? wrapHexCoord(unit.position, state.map.width)
      : unit.position;
    const key = hexKey(position);
    const presentations = byTile.get(key) ?? [];
    presentations.push({
      id: unit.id,
      owner: unit.owner,
      type: unit.type,
      healthBand: healthBand(unit.health),
    });
    byTile.set(key, presentations);
  }
  for (const presentations of byTile.values()) {
    presentations.sort((left, right) => left.id.localeCompare(right.id));
  }
  return byTile;
}

type CityAtTile = (tileKey: string) => City | undefined;

/** The city `Object.values(state.cities).find(...)` would return for a tile. */
function findCityAtTile(state: GameState): CityAtTile {
  return tileKey => Object.values(state.cities).find(candidate => hexKey(candidate.position) === tileKey);
}

/**
 * #1934: the same answer as `findCityAtTile`, built once for a whole refresh: the first city in `state.cities` order
 * standing on each tile.
 */
function indexCitiesByTile(state: GameState): CityAtTile {
  const byTile = new Map<string, City>();
  for (const city of Object.values(state.cities)) {
    const key = hexKey(city.position);
    if (!byTile.has(key)) byTile.set(key, city);
  }
  return tileKey => byTile.get(tileKey);
}

function createTilePresentation(
  state: GameState,
  tile: HexTile,
  units: LastSeenUnitPresentation[],
  cityAt: CityAtTile = findCityAtTile(state),
  tileKey: string = hexKey(tile.coord),
): LastSeenTilePresentation {
  const city = cityAt(tileKey);
  const hasRail = resolveTileHasRail(
    Boolean(tile.hasRoad),
    tile.owner,
    tile.owner ? state.civilizations[tile.owner]?.techState.completed : undefined,
  );
  return {
    coord: { ...tile.coord },
    terrain: tile.terrain,
    elevation: tile.elevation,
    resource: tile.resource,
    improvement: tile.improvement,
    improvementTurnsLeft: tile.improvementTurnsLeft,
    owner: tile.owner,
    hasRiver: tile.hasRiver,
    wonder: tile.wonder,
    hasRoad: tile.hasRoad,
    hasRail,
    city: city
      ? {
          id: city.id, name: city.name, owner: city.owner, population: city.population,
          defense: city.buildings.includes('walls') || city.buildings.includes('star_fort') ? 'fortified' : 'open',
          hpBand: healthBand(city.hp ?? 100),
        }
      : undefined,
    observedTurn: state.turn,
    source: 'observed',
    ...(units.length > 0 ? { units } : {}),
  };
}

export function createLastSeenTilePresentation(
  state: GameState,
  viewerId: string,
  tile: HexTile,
): LastSeenTilePresentation {
  return createTilePresentation(
    state,
    tile,
    visibleUnitsByTile(state, viewerId).get(hexKey(tile.coord)) ?? [],
  );
}

export function refreshLastSeenPresentationsForCiv(state: GameState, viewerId: string): GameState {
  const civ = state.civilizations[viewerId];
  if (!civ?.visibility) return state;

  const lastSeen = { ...(civ.visibility.lastSeen ?? {}) };
  const unitsByTile = visibleUnitsByTile(state, viewerId);
  const cityAt = indexCitiesByTile(state);
  const tiles = state.map.tiles;
  const keys = mapTileKeys(tiles);
  const coordKey = mapTileCoordKeys(tiles);
  const visibilityTiles = civ.visibility.tiles;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const tile = tiles[key]!;
    // `getVisibility(civ.visibility, coord)`, keyed through the round's saved coordinate keys.
    const tileKey = coordKey(index, key, tile);
    if (visibilityTiles[tileKey] !== 'visible') continue;
    const coord = tile.coord ?? parseHexKey(key);
    lastSeen[key] = createTilePresentation(
      state,
      { ...tile, coord },
      unitsByTile.get(key) ?? [],
      cityAt,
      tileKey,
    );
  }

  return {
    ...state,
    civilizations: {
      ...state.civilizations,
      [viewerId]: {
        ...civ,
        visibility: { ...civ.visibility, lastSeen },
      },
    },
  };
}

/**
 * One-time migration for old saves that have fog tiles but no lastSeen entries.
 * Builds snapshots from the current live map state for any fogged tile that
 * lacks a snapshot. Visible tiles are handled by the normal refresh cycle.
 * Does not overwrite existing entries.
 */
export function reconstructLastSeenFromMap(state: GameState, civId: string): void {
  const civ = state.civilizations[civId];
  if (!civ?.visibility) return;
  civ.visibility.lastSeen ??= {};
  for (const [key, tile] of Object.entries(state.map.tiles)) {
    const coord = tile.coord ?? parseHexKey(key);
    if (!isFog(civ.visibility, coord)) continue;
    if (civ.visibility.lastSeen[key]) continue;
    const {
      observedTurn: _observedTurn,
      units: _units,
      ...presentation
    } = createTilePresentation(state, { ...tile, coord }, []);
    civ.visibility.lastSeen[key] = {
      ...presentation,
      source: 'legacy-reconstructed',
    };
  }
}

export function updateAndRefreshVisibility(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ?.visibility) return state;
  const units = getOwnedUnits(state, civId);
  const cityPositions = civ.cities
    .map(id => state.cities[id]?.position)
    .filter((p): p is HexCoord => p !== undefined);
  const activeNPs = getActiveNationalProjectsForCiv(state, civId);
  const { visibility } = updateVisibility(
    civ.visibility,
    units,
    state.map,
    cityPositions,
    unit => getVisionBonus(unit.type, civ.techState.completed, activeNPs),
    getCivCityVisionBonus(state, civId),
  );
  let next: GameState = {
    ...state,
    civilizations: {
      ...state.civilizations,
      [civId]: { ...civ, visibility },
    },
  };
  next = refreshLastSeenPresentationsForCiv(next, civId);
  next = applyReconReveals(next, civId);
  return next;
}
