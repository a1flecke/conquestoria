import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import type { GameMap } from './world.types';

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
 * True only when the tags prove `to` cannot be walked to from `from`: two different landmasses. Water and untagged
 * tiles answer false, so a ship or a target in the water is never ruled out (#2302).
 */
export function isOnAnotherLandmass(map: GameMap, from: HexCoord, to: HexCoord): boolean {
  return areTaggedLandmassesConnected(map, from, to) === false;
}
