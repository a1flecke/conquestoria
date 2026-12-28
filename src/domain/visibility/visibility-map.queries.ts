import type { GameMap } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapHexesInRange, wrapHexCoord } from '@/kernel/hex-utils';
import type { VisibilityMap, VisibilityState } from './visibility.types';

export function getVisibility(vis: VisibilityMap | undefined, coord: HexCoord): VisibilityState {
  return vis?.tiles[hexKey(coord)] ?? 'unexplored';
}

export function isVisible(vis: VisibilityMap, coord: HexCoord): boolean {
  return getVisibility(vis, coord) === 'visible';
}

export function isFog(vis: VisibilityMap, coord: HexCoord): boolean {
  return getVisibility(vis, coord) === 'fog';
}

export function isUnexplored(vis: VisibilityMap, coord: HexCoord): boolean {
  return getVisibility(vis, coord) === 'unexplored';
}

const UNBOUNDED_FLAT_MAP = { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER, wrapsHorizontally: false } as const;

export function getVisibilityRange(center: HexCoord, range: number, map?: GameMap): HexCoord[] {
  return mapHexesInRange(map ?? UNBOUNDED_FLAT_MAP, center, range);
}

export function canonicalVisibilityCoord(coord: HexCoord, map?: GameMap): HexCoord {
  return map?.wrapsHorizontally ? wrapHexCoord(coord, map.width) : coord;
}
