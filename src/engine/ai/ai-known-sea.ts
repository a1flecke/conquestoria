import type { Unit } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import { requireIndex, entryOf } from '@/kernel/record-entry';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { getMovementCostForUnitInContext } from '@/systems/unit-movement-cost';

interface SeaMap {
  readonly width: number;
  readonly height: number;
  readonly wrapsHorizontally: boolean;
  readonly tiles: Readonly<Record<string, { readonly terrain: string } | undefined>>;
}

const isSea = (terrain: string | undefined) => terrain === 'ocean' || terrain === 'coast';

/**
 * Every water tile joined to `start` on `map`, the owner's known map, plus `start` itself (a docked ship stands on
 * land). Every sea tile counts, whatever the hull may enter and whoever is in the way, so the answer never leaves out
 * a place the ship could reach. #1866/#1922.
 */
export function knownSeaKeys(map: SeaMap, start: HexCoord): ReadonlySet<string> {
  const sea = new Set([hexKey(start)]);
  const queue = [start];
  for (let index = 0; index < queue.length; index += 1) {
    for (const neighbor of mapNeighbors(map, requireIndex(queue, index))) {
      const key = hexKey(neighbor);
      if (sea.has(key) || !isSea(entryOf(map.tiles, key)?.terrain)) continue;
      sea.add(key);
      queue.push(neighbor);
    }
  }
  return sea;
}

/**
 * #2308: the steps from the nearest of `from` to every water tile of `map` that a hull of this type can sail to. A
 * coastal hull never crosses open ocean. Every step at sea costs the same, so these are also the steps back.
 */
export function sailingSteps(map: SeaMap, hull: Unit['type'], from: readonly HexCoord[]): ReadonlyMap<string, number> {
  const steps = new Map(from.map(hex => [hexKey(hex), 0]));
  const queue = [...from];
  for (let index = 0; index < queue.length; index += 1) {
    const hex = requireIndex(queue, index);
    const next = (steps.get(hexKey(hex)) ?? 0) + 1;
    for (const neighbor of mapNeighbors(map, hex)) {
      const key = hexKey(neighbor);
      const terrain = entryOf(map.tiles, key)?.terrain;
      if (steps.has(key) || terrain === undefined || getMovementCostForUnitInContext({ type: hull }, terrain) === Infinity) continue;
      steps.set(key, next);
      queue.push(neighbor);
    }
  }
  return steps;
}

/** Is `target` on this sea, or a coastal tile beside it? */
export function isOnSea(map: SeaMap, sea: ReadonlySet<string>, target: HexCoord): boolean {
  return sea.has(hexKey(target)) || mapNeighbors(map, target).some(neighbor => sea.has(hexKey(neighbor)));
}

/** The first of `targets` on each known sea, so that a costly question about a whole fleet is asked once for each. */
export function firstOnEachSea<T extends { readonly position: HexCoord }>(map: SeaMap, targets: readonly T[]): T[] {
  const seas: Array<ReadonlySet<string>> = [];
  return targets.filter(({ position }) => {
    if (seas.some(sea => isOnSea(map, sea, position))) return false;
    seas.push(knownSeaKeys(map, position));
    return true;
  });
}

/**
 * #1934: the target a ship should sail for: the nearest one on its own known sea. Nearest by straight line alone sent
 * ships after a target across a strip of land, which they could never reach, past one on the water they were on.
 * `tiers` go from most to least wanted, and a reachable target of a lower tier beats an unreachable one above it.
 * When none is known to be on the ship's sea (the water between is unexplored), the nearest of the first tier stands.
 */
export function nearestSeaTarget<T extends { readonly position: HexCoord }>(
  map: SeaMap,
  from: HexCoord,
  tiers: readonly (readonly T[])[],
): T | undefined {
  const ranked = tiers.map(tier => tier
    .map(target => ({ target, distance: mapDistance(map, from, target.position) }))
    // straight-line: cheap pre-sort for nearestSeaTarget, which then asks for sea reach
    .sort((left, right) =>
      left.distance - right.distance
      || left.target.position.q - right.target.position.q
      || left.target.position.r - right.target.position.r)
    .map(({ target }) => target)).filter(tier => tier.length > 0);
  if (ranked.length === 0) return undefined;
  const sea = knownSeaKeys(map, from);
  for (const tier of ranked) {
    const reachable = tier.find(target => isOnSea(map, sea, target.position));
    if (reachable) return reachable;
  }
  return ranked[0]?.[0];
}
