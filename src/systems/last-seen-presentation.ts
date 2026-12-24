import { entryOf, requireIndex } from '@/systems/record-entry';
import { withMajorCiv } from '@/systems/civilization-liveness';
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
import type { VisibilityUpdate } from '@/systems/fog-of-war';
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

/**
 * Records what `viewerId` sees now in its last-seen memory: every tile its visibility holds as `'visible'` gets a fresh
 * presentation, in map key order.
 *
 * #1934: pass the `updateVisibility` result that produced the civilization's current visibility, and only the tiles it
 * revealed are visited instead of all 6,400 map tiles. It is used only while the state still holds that very
 * visibility object (so its tiles are exactly the revealed keys) and each revealed key names its own tile; otherwise,
 * or without it, the map is walked as before. Both visit the same tiles and add new keys in map key order.
 */
export function refreshLastSeenPresentationsForCiv(
  state: GameState,
  viewerId: string,
  update?: VisibilityUpdate,
): GameState {
  const civ = state.civilizations[viewerId];
  if (!civ?.visibility) return state;

  const lastSeen = { ...(civ.visibility.lastSeen ?? {}) };
  const unitsByTile = visibleUnitsByTile(state, viewerId);
  const cityAt = indexCitiesByTile(state);
  const tiles = state.map.tiles;
  const record = (key: string, tile: HexTile, coord: HexCoord, tileKey: string) => {
    lastSeen[key] = createTilePresentation(
      state,
      { ...tile, coord },
      unitsByTile.get(key) ?? [],
      cityAt,
      tileKey,
    );
  };

  const visibleKeys = update && update.visibility === civ.visibility
    ? ownKeyedVisibleTiles(tiles, update.visibleKeys)
    : null;
  if (visibleKeys) {
    const unseen: string[] = [];
    for (const key of visibleKeys) {
      const tile = requireIndex(tiles, key);
      if (Object.hasOwn(lastSeen, key)) record(key, tile, tile.coord, key);
      else unseen.push(key);
    }
    for (const key of inMapKeyOrder(tiles, unseen)) record(key, requireIndex(tiles, key), requireIndex(tiles, key).coord, key);
  } else {
    const keys = mapTileKeys(tiles);
    const coordKey = mapTileCoordKeys(tiles);
    const visibilityTiles = civ.visibility.tiles;
    for (let index = 0; index < keys.length; index++) {
      const key = requireIndex(keys, index);
      const tile = requireIndex(tiles, key);
      // `getVisibility(civ.visibility, coord)`, keyed through the round's saved coordinate keys.
      const tileKey = coordKey(index, key, tile);
      if (visibilityTiles[tileKey] !== 'visible') continue;
      record(key, tile, tile.coord ?? parseHexKey(key), tileKey);
    }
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
 * The revealed keys, when each names a tile whose own coordinate gives that key, so the map walk would visit exactly
 * these tiles under these keys (a tile's coordinate is the key it is stored under, and nothing rewrites it); `null`
 * when one does not, and the caller walks the map instead.
 */
function ownKeyedVisibleTiles(tiles: GameState['map']['tiles'], keys: readonly string[]): readonly string[] | null {
  for (const key of keys) {
    const coord = tiles[key]?.coord;
    if (!coord || hexKey(coord) !== key) return null;
  }
  return keys;
}

const mapKeyIndexes = new WeakMap<readonly string[], Map<string, number>>();

/** `keys` sorted into the tile record's own key order, the order a map walk adds them in. */
function inMapKeyOrder(tiles: GameState['map']['tiles'], keys: readonly string[]): readonly string[] {
  if (keys.length < 2) return keys;
  const order = mapTileKeys(tiles);
  let indexes = mapKeyIndexes.get(order);
  if (!indexes) {
    indexes = new Map(order.map((key, index) => [key, index]));
    mapKeyIndexes.set(order, indexes);
  }
  const byIndex = indexes;
  return [...keys].sort((left, right) => byIndex.get(left)! - byIndex.get(right)!);
}

/**
 * One-time migration for old saves that have fog tiles but no lastSeen entries.
 * Builds snapshots from the current live map state for any fogged tile that
 * lacks a snapshot. Visible tiles are handled by the normal refresh cycle.
 * Does not overwrite existing entries.
 */
export function reconstructLastSeenFromMap(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ?.visibility) return state;
  const lastSeen: Record<string, LastSeenTilePresentation> = { ...civ.visibility.lastSeen };
  for (const [key, tile] of Object.entries(state.map.tiles)) {
    const coord = tile.coord ?? parseHexKey(key);
    if (!isFog(civ.visibility, coord)) continue;
    if (lastSeen[key]) continue;
    const {
      observedTurn: _observedTurn,
      units: _units,
      ...presentation
    } = createTilePresentation(state, { ...tile, coord }, []);
    lastSeen[key] = {
      ...presentation,
      source: 'legacy-reconstructed',
    };
  }
  return withMajorCiv(state, civId, current => ({ ...current, visibility: { ...current.visibility, lastSeen } }));
}

/**
 * #1934: map knowledge a civ is told rather than sees (interrogation's map intel). Each tile it has never explored
 * becomes fog, remembered as it stands now: a fogged tile with no memory is what `reconstructLastSeenFromMap` fills
 * on every load, so writing fog alone made a reloaded game diverge from a live one. A tile it has already explored
 * keeps its own view: a visible tile is never downgraded, and a fogged one keeps its memory.
 */
export function rememberTilesLearnedSecondHand(
  state: GameState,
  viewerId: string,
  coords: readonly HexCoord[],
): GameState {
  const civ = entryOf(state.civilizations, viewerId);
  if (!civ) return state;
  let tiles = civ.visibility.tiles;
  let lastSeen = civ.visibility.lastSeen ?? {};
  for (const coord of coords) {
    const key = hexKey(coord);
    const tile = entryOf(state.map.tiles, key);
    if (!tile || (entryOf(tiles, key) ?? 'unexplored') !== 'unexplored') continue;
    tiles = { ...tiles, [key]: 'fog' };
    lastSeen = { ...lastSeen, [key]: createLastSeenTilePresentation(state, viewerId, { ...tile, coord: { ...coord } }) };
  }
  if (tiles === civ.visibility.tiles) return state;
  return {
    ...state,
    civilizations: {
      ...state.civilizations,
      [viewerId]: { ...civ, visibility: { ...civ.visibility, tiles, lastSeen } },
    },
  };
}

/**
 * #1985: tiles a civ sees with other eyes than its own units' and cities' sight (a spy's). They become visible and are
 * remembered as they stand, as a tile its own sight reveals is; written as visible alone, they faded to fog with no
 * memory, which `reconstructLastSeenFromMap` fills on every load, so a reloaded game diverged from a live one.
 */
export function seeTilesWithOtherEyes(
  state: GameState,
  viewerId: string,
  coords: readonly HexCoord[],
): GameState {
  const civ = entryOf(state.civilizations, viewerId);
  if (!civ) return state;
  const tiles = { ...civ.visibility.tiles };
  const lastSeen = { ...(civ.visibility.lastSeen ?? {}) };
  for (const coord of coords) {
    const key = hexKey(coord);
    const tile = entryOf(state.map.tiles, key);
    if (!tile) continue;
    tiles[key] = 'visible';
    lastSeen[key] = createLastSeenTilePresentation(state, viewerId, { ...tile, coord: { ...coord } });
  }
  return {
    ...state,
    civilizations: {
      ...state.civilizations,
      [viewerId]: { ...civ, visibility: { ...civ.visibility, tiles, lastSeen } },
    },
  };
}

export function updateAndRefreshVisibility(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ?.visibility) return state;
  const units = getOwnedUnits(state, civId);
  const cityPositions = civ.cities
    .map(id => state.cities[id]?.position)
    .filter((p): p is HexCoord => p !== undefined);
  const activeNPs = getActiveNationalProjectsForCiv(state, civId);
  const update = updateVisibility(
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
      [civId]: { ...civ, visibility: update.visibility },
    },
  };
  next = refreshLastSeenPresentationsForCiv(next, civId, update);
  next = applyReconReveals(next, civId);
  return next;
}
