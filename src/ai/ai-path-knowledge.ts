import type { GameMap, GameState, HexTile } from '@/core/types';
import { getVisibility } from '@/systems/fog-of-war';
import { isTrustedObservedLastSeenTile } from '@/systems/last-seen-presentation';
import { mapTileCoordKeys, mapTileKeys } from '@/systems/map-tile-keys';

/** Terrain and ownership actually observed by this actor, shared by planning and tactics. */
export function buildKnownPathMap(state: Readonly<GameState>, civId: string): GameMap {
  const actor = state.civilizations[civId];
  const knownMap: GameMap = { ...state.map, tiles: {}, rivers: [] };
  if (!actor) return knownMap;
  // Last-seen tiles remember the presence of a river, not its exact edge. Never
  // consult a hidden live edge to optimize a belief route.
  knownMap.rivers = state.map.rivers.filter(edge =>
    getVisibility(actor.visibility, edge.from) === 'visible'
    || getVisibility(actor.visibility, edge.to) === 'visible');
  // #1934: this runs for every routing question of every AI turn. It walks the round's saved tile key list (the keys
  // of `Object.entries`, in the same order, `map-tile-keys.ts`) and copies a visible tile with `copyPlainValue`
  // rather than `structuredClone`.
  const visibilityTiles = actor.visibility.tiles;
  const lastSeen = actor.visibility.lastSeen;
  const tiles = state.map.tiles;
  const known = knownMap.tiles;
  const keys = mapTileKeys(tiles);
  const coordKey = mapTileCoordKeys(tiles);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const tile = tiles[key]!;
    const visibility = visibilityTiles[coordKey(index, key, tile)] ?? 'unexplored';
    if (visibility === 'visible') {
      known[key] = copyPlainValue(tile) as HexTile;
      continue;
    }
    if (visibility !== 'fog') continue;
    const snapshot = lastSeen?.[key];
    if (!isTrustedObservedLastSeenTile(snapshot)) continue;
    known[key] = {
      coord: { ...snapshot.coord },
      terrain: snapshot.terrain,
      elevation: snapshot.elevation,
      resource: snapshot.resource,
      improvement: snapshot.improvement,
      improvementTurnsLeft: snapshot.improvementTurnsLeft,
      owner: snapshot.owner,
      hasRiver: snapshot.hasRiver,
      wonder: snapshot.wonder,
      hasRoad: snapshot.hasRoad,
      // The landmass key is fixed at map generation. This hex was already observed.
      regionKey: tile.regionKey,
    };
  }
  return knownMap;
}

/**
 * A deep copy of plain JSON data, equal to `structuredClone` for what a `GameState` holds: the same keys in the same
 * order (an own key holding `undefined` included), arrays and records copied, primitives kept.
 */
function copyPlainValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(copyPlainValue);
  const source = value as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const key in source) copy[key] = copyPlainValue(source[key]);
  return copy;
}
