import type { Draft } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';
import type { GameMap, HexTile } from './world.types';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';

const MIN_CONTINENT_TILES = 9;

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

  // Sort largest first, tie-breaking deterministically by lowest tile key
  const minKeyOf = (component: readonly string[]) =>
    component.reduce((best, key) => (key < best ? key : best), component[0] ?? '');
  components.sort((a, b) => b.length - a.length || minKeyOf(a).localeCompare(minKeyOf(b)));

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
