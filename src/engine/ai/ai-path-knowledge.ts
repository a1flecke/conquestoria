import type { GameMap, GameState, HexCoord, HexTile, UnitType } from '@/core/types';
import type { KnownMap } from '@/systems/actor-perception';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { getMovementCost, getMovementCostForUnitInContext } from '@/systems/unit-movement-cost';
import { getVisibility } from '@/systems/fog-of-war';
import { isTrustedObservedLastSeenTile } from '@/systems/last-seen-presentation';
import { mapTileCoordKeys, mapTileKeys } from '@/systems/map-tile-keys';
import { entryOf, requireIndex } from '@/systems/record-entry';
import { getSeenForeignOccupiedKeys } from '@/systems/unit-movement-validation';
import { getMajorCiv } from '@/systems/civilization-liveness';

/** Terrain and ownership actually observed by this actor, shared by planning and tactics. */
export function buildKnownPathMap(state: Readonly<GameState>, civId: string): KnownMap {
  const actor = state.civilizations[civId];
  if (!actor) return { ...state.map, tiles: {}, rivers: [] } as GameMap as KnownMap;
  // Last-seen tiles remember the presence of a river, not its exact edge. Never
  // consult a hidden live edge to optimize a belief route.
  const rivers = state.map.rivers.filter(edge =>
    getVisibility(actor.visibility, edge.from) === 'visible'
    || getVisibility(actor.visibility, edge.to) === 'visible');
  // #1934: this runs for every routing question of every AI turn. It walks the round's saved tile key list (the keys
  // of `Object.entries`, in the same order, `map-tile-keys.ts`) and copies a visible tile with `copyPlainValue`
  // rather than `structuredClone`.
  const visibilityTiles = actor.visibility.tiles;
  const lastSeen = actor.visibility.lastSeen;
  const tiles = state.map.tiles;
  const known: Record<string, HexTile> = {};
  const keys = mapTileKeys(tiles);
  const coordKey = mapTileCoordKeys(tiles);
  for (let index = 0; index < keys.length; index++) {
    const key = requireIndex(keys, index);
    const tile = requireIndex(tiles, key);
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
  return { ...state.map, tiles: known, rivers } as GameMap as KnownMap;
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

/**
 * #1866: the nearest land tile, walking over known land from `origins`, that borders a tile this civ has never
 * explored: where a scout should go to see more of its own landmass. Null once everything reachable on foot has been
 * seen. Reads only the civ's own known map and visibility (`isUnexplored`), so it cannot learn anything hidden. Breadth
 * first, so the first frontier found is the nearest; neighbours are visited in `mapNeighbors` order, origins in the
 * order given.
 *
 * #1934: `isBlocked` names the known tiles the walker may never enter (a foreign city, a camp). The search does not
 * walk through them: a frontier only reachable past one is no frontier for that walker, and the planner left a scout
 * beside such a city to an auto-explore that had no move.
 */
export function findLandFrontier(
  knownMap: KnownMap,
  origins: readonly HexCoord[],
  isUnexplored: (coord: HexCoord) => boolean,
  isBlocked: (key: string) => boolean = () => false,
): HexCoord | null {
  return findFrontier(knownMap, origins.filter(origin => {
    const tile = entryOf(knownMap.tiles, hexKey(origin));
    return tile !== undefined && Number.isFinite(getMovementCost(tile.terrain));
  }), isUnexplored, tile => Number.isFinite(getMovementCost(tile.terrain)) && !isBlocked(hexKey(tile.coord)));
}

/**
 * #1934: where a walk along `route` (a believed route over the civ's known map, start first) should stop: its last step
 * before the first one the civ cannot see, or null when it has none in sight. Past sight, a city founded or a camp raised
 * since the civ last looked may close the way; the executor then refused the journey before the unit moved, so the unit
 * never saw why, and the same journey was ordered every round. Nothing unseen stands on a visible tile, so this leg can
 * be walked; from its end the unit plans again with what it has seen. When the whole route is in sight it is the
 * route's end. It never ends where `canStopAt` refuses: a tile another civ's unit stands on in sight would refuse the
 * journey there (the walk itself goes round such a tile).
 */
export function lastStepInSight(
  route: readonly HexCoord[] | null,
  isVisible: (coord: HexCoord) => boolean,
  canStopAt: (coord: HexCoord) => boolean = () => true,
): HexCoord | null {
  let end: HexCoord | null = null;
  for (const step of route?.slice(1) ?? []) {
    if (!isVisible(step)) break;
    if (canStopAt(step)) end = step;
  }
  return end ? { ...end } : null;
}

/**
 * #1934: the sea counterpart of `findLandFrontier`: the nearest known water tile `hull` can sail, from `origins` (a port
 * on land, or the ship itself), that borders a tile this civ has never explored. Where a ship should go to see more of
 * the world: a civ alone on its landmass meets no one any other way. The port itself is never the answer.
 */
export function findSeaFrontier(
  knownMap: KnownMap,
  origins: readonly HexCoord[],
  isUnexplored: (coord: HexCoord) => boolean,
  hull: UnitType,
): HexCoord | null {
  const sailable = (tile: HexTile) => Number.isFinite(getMovementCostForUnitInContext({ type: hull }, tile.terrain));
  return findFrontier(knownMap, origins.filter(origin => entryOf(knownMap.tiles, hexKey(origin)) !== undefined), isUnexplored, sailable);
}

/**
 * Breadth first from `origins` over known tiles `canEnter` accepts, to the first such tile with an unexplored neighbour.
 * Origins start the search whether or not they can be entered (a port city on land), but only an enterable tile is
 * ever the answer.
 */
function findFrontier(
  knownMap: KnownMap,
  origins: readonly HexCoord[],
  isUnexplored: (coord: HexCoord) => boolean,
  canEnter: (tile: HexTile) => boolean,
): HexCoord | null {
  const enterable = (key: string): boolean => {
    const tile = entryOf(knownMap.tiles, key);
    return tile !== undefined && canEnter(tile);
  };
  const visited = new Set<string>();
  let layer: HexCoord[] = [];
  for (const origin of origins) {
    const key = hexKey(origin);
    if (visited.has(key)) continue;
    visited.add(key);
    layer.push(origin);
  }
  while (layer.length > 0) {
    const next: HexCoord[] = [];
    for (const current of layer) {
      const neighbors = mapNeighbors(knownMap, current);
      if (enterable(hexKey(current)) && neighbors.some(neighbor => isUnexplored(neighbor))) return current;
      for (const neighbor of neighbors) {
        const key = hexKey(neighbor);
        if (visited.has(key) || !enterable(key)) continue;
        visited.add(key);
        next.push(neighbor);
      }
    }
    layer = next;
  }
  return null;
}

/** #1934: the tiles where this civ sees another civ's unit standing. No journey of its ends on one, and no settler of
 * its may walk through one. Fog-safe: units of civs it has not met count, since it sees them; a concealed unit does not. */
export function visibleForeignUnitKeys(state: GameState, civId: string): Set<string> {
  // #1934: the resolver's own rule, so a concealed unit stays out of the AI's plans as it stays out of a detour.
  return getSeenForeignOccupiedKeys(state, civId, civId);
}

/** #1693: the barbarian camps this civ has explored. It remembers a camp like a city, in sight or not. */
export function knownCampKeys(state: GameState, civId: string): Set<string> {
  const visibility = getMajorCiv(state.civilizations, civId)?.visibility;
  if (!visibility) return new Set();
  return new Set(Object.values(state.barbarianCamps)
    .filter(camp => getVisibility(visibility, camp.position) !== 'unexplored')
    .map(camp => hexKey(camp.position)));
}

/** #1934: the tiles no settler of this civ may walk through or settle on, as far as it knows: another civ's unit it
 * sees standing there, or a camp it remembers (no unit of a civ may enter a camp's tile). */
export function settlerClosedKeys(state: GameState, civId: string): Set<string> {
  return new Set([...visibleForeignUnitKeys(state, civId), ...knownCampKeys(state, civId)]);
}
