import type { HexCoord } from '@/core/types/hex';
import { hexKey, mapDistance } from '@/systems/hex-utils';
import { entryOf } from '@/systems/record-entry';

interface LandmassMap {
  readonly width: number;
  readonly wrapsHorizontally: boolean;
  readonly tiles: Readonly<Record<string, { readonly regionKey?: string } | undefined>>;
}

/** The landmass a tile belongs to, as far as `map` says. */
export function landmassOf(map: LandmassMap, coord: HexCoord): string | undefined {
  return entryOf(map.tiles, hexKey(coord))?.regionKey;
}

/**
 * #1934: the position nearest `target`, one on `landmass` (by default the target's own) before any across water. The
 * nearest by straight line alone made a city across a strait the start of a march no unit could make, so the war or
 * hunt was never planned although another city of the civ stood on the target's own land.
 */
export function nearestOnLandmass(
  map: LandmassMap,
  positions: readonly HexCoord[],
  target: HexCoord,
  landmass: string | undefined = landmassOf(map, target),
): HexCoord | undefined {
  const rank = (position: HexCoord) => landmass !== undefined && landmassOf(map, position) === landmass ? 0 : 1;
  // straight-line: distance only orders positions within a landmass
  return [...positions].sort((left, right) => rank(left) - rank(right)
    || mapDistance(map, left, target) - mapDistance(map, right, target)
    || hexKey(left).localeCompare(hexKey(right)))[0];
}
