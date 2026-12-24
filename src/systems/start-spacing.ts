/** How far apart major civilizations start, for every placer and for the homeland choice (#2056). */
import type { HexCoord } from '@/kernel/hex';
import { mapDistance } from '@/kernel/hex-utils';

export const MIN_MAJOR_CIV_START_DISTANCE = 9;

export function getMinimumStartDistance(_map: { readonly width: number; readonly height: number }): number {
  return MIN_MAJOR_CIV_START_DISTANCE;
}

export function getStartPositionDistance(
  map: Parameters<typeof mapDistance>[0],
  a: HexCoord,
  b: HexCoord,
): number {
  return mapDistance(map, a, b);
}
