import type { Draft } from '@/kernel/immutability';
import { requireIndex } from '@/systems/record-entry';
import type { GameMap, HexCoord, HexTile } from '@/core/types';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';

const MIN_CONTINENT_TILES = 9;

/**
 * Return exact default-land connectivity when both tiles have canonical
 * landmass tags. `tagLandmassRegions` follows the horizontal seam, so one tag is
 * one landmass. A save tagged before that (or a hand-built fixture) can still
 * hold two tags for one landmass that meet only at the seam, which this small
 * tag graph accounts for. `undefined` means the map lacks complete tags, so a
 * caller must use its canonical pathfinding fallback instead.
 */
export function areTaggedLandmassesConnected(
  map: GameMap,
  from: HexCoord,
  to: HexCoord,
): boolean | undefined {
  const fromRegion = map.tiles[hexKey(from)]?.regionKey;
  const toRegion = map.tiles[hexKey(to)]?.regionKey;
  if (!fromRegion || !toRegion) return undefined;
  if (fromRegion === toRegion) return true;
  if (!map.wrapsHorizontally) return false;

  const seamConnections = new Map<string, Set<string>>();
  const connect = (left: string, right: string): void => {
    if (left === right) return;
    const leftConnections = seamConnections.get(left) ?? new Set<string>();
    leftConnections.add(right);
    seamConnections.set(left, leftConnections);
    const rightConnections = seamConnections.get(right) ?? new Set<string>();
    rightConnections.add(left);
    seamConnections.set(right, rightConnections);
  };
  for (const q of new Set([0, map.width - 1])) {
    for (let r = 0; r < map.height; r++) {
      const tile = map.tiles[hexKey({ q, r })];
      if (!tile?.regionKey) continue;
      for (const neighbor of mapNeighbors(map, tile.coord)) {
        if (neighbor.q !== 0 && neighbor.q !== map.width - 1) continue;
        const neighborRegion = map.tiles[hexKey(neighbor)]?.regionKey;
        if (neighborRegion) connect(tile.regionKey, neighborRegion);
      }
    }
  }

  const visited = new Set([fromRegion]);
  const pending = [fromRegion];
  while (pending.length > 0) {
    const region = pending.pop()!;
    for (const neighbor of seamConnections.get(region) ?? []) {
      if (neighbor === toRegion) return true;
      if (!visited.has(neighbor)) {
        visited.add(neighbor);
        pending.push(neighbor);
      }
    }
  }
  return false;
}

/**
 * Tag every land tile with its landmass (`continent-N` / `island-N`, largest first). On a wrapping map a
 * landmass that crosses the horizontal seam is one landmass, so its tiles share one tag: code that compares
 * two tiles' `regionKey` (the foreign-landmass founding bonus, threat pressure, AI sea routing) relies on it.
 * The caller's map is not written; tagging a map under construction gives tiles that are still the caller's to write.
 */
export function tagLandmassRegions(map: Draft<GameMap>): Record<string, Draft<HexTile>>;
export function tagLandmassRegions(map: GameMap): Record<string, HexTile>;
export function tagLandmassRegions(map: GameMap): Record<string, HexTile> {
  const tiles: Record<string, HexTile> = { ...map.tiles };
  const visited = new Set<string>();
  const components: string[][] = [];

  for (const key of Object.keys(tiles)) {
    const tile = requireIndex(tiles, key);
    if (visited.has(key)) continue;
    if (tile.terrain === 'ocean' || tile.terrain === 'coast') continue;

    // BFS flood-fill
    const component: string[] = [];
    const queue: string[] = [key];
    visited.add(key);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      component.push(cur);
      const [q, r] = cur.split(',').map(Number);
      if (q === undefined || r === undefined) throw new Error(`Invalid tile key: ${cur}`);
      const neighbors = mapNeighbors(map, { q, r });
      for (const nb of neighbors) {
        const nbKey = hexKey(nb);
        if (visited.has(nbKey)) continue;
        const nbTile = tiles[nbKey];
        if (!nbTile) continue;
        if (nbTile.terrain === 'ocean' || nbTile.terrain === 'coast') continue;
        visited.add(nbKey);
        queue.push(nbKey);
      }
    }
    components.push(component);
  }

  // Sort largest first
  components.sort((a, b) => b.length - a.length);

  let continentIdx = 0;
  let islandIdx = 0;
  for (const component of components) {
    const id = component.length >= MIN_CONTINENT_TILES
      ? `continent-${continentIdx++}`
      : `island-${islandIdx++}`;
    for (const key of component) {
      tiles[key] = { ...requireIndex(tiles, key), regionKey: id };
    }
  }

  return tiles;
}

/**
 * True only when the tags prove `to` cannot be walked to from `from`: two different landmasses. Water and untagged
 * tiles answer false, so a ship or a target in the water is never ruled out (#2302).
 */
export function isOnAnotherLandmass(map: GameMap, from: HexCoord, to: HexCoord): boolean {
  return areTaggedLandmassesConnected(map, from, to) === false;
}
