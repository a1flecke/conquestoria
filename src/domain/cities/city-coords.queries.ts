import type { GameMap } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { mapDistance, wrapHexCoord } from '@/kernel/hex-utils';

export function canonicalizeCityCoord(coord: HexCoord, map: GameMap): HexCoord {
  return map.wrapsHorizontally ? wrapHexCoord(coord, map.width) : { ...coord };
}

export function cityDistance(a: HexCoord, b: HexCoord, map: GameMap): number {
  return mapDistance(map, a, b);
}
