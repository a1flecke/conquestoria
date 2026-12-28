import type { GameState, HexTile } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import type { LastSeenTilePresentation } from './visibility.types';
import { getMajorCiv, withMajorCiv } from '@/domain/civs';
import { mapTileCoordKeys, mapTileKeys } from '@/domain/world';
import { hexKey } from '@/kernel/hex-utils';
import { entryOf, requireIndex } from '@/kernel/record-entry';
import { createLastSeenTilePresentation, createTilePresentation, indexCitiesByTile, visibleUnitsByTile } from './last-seen.queries';
import type { VisibilityUpdate } from './sight.commands';
import { isFog } from './visibility-map.queries';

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
      record(key, tile, tile.coord, tileKey);
    }
  }

  return withMajorCiv(state, viewerId, current => ({
    ...current,
    visibility: { ...current.visibility, lastSeen },
  }));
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
    const coord = tile.coord;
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
  const civ = getMajorCiv(state.civilizations, viewerId);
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
  return withMajorCiv(state, viewerId, current => ({ ...current, visibility: { ...current.visibility, tiles, lastSeen } }));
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
  const civ = getMajorCiv(state.civilizations, viewerId);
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
  return withMajorCiv(state, viewerId, current => ({ ...current, visibility: { ...current.visibility, tiles, lastSeen } }));
}
