import type { HexCoord } from '@/kernel/hex';
import {
  getWrappedHexesInRange, getWrappedHexNeighbors, hexDistance, hexesInRange,
  hexKey, hexNeighbors, hexRound, wrapHexCoord, wrappedHexDistance,
} from '@/kernel/deterministic-hex-plane';

export { hexKey, wrapHexCoord };

export function parseHexKey(key: string): HexCoord {
  const [q, r] = key.split(',').map(Number);
  if (q === undefined || r === undefined) throw new Error(`Incomplete hex key: ${key}`);
  return { q, r };
}

// --- Pixel conversion (pointy-top hexes) ---

export function hexToPixel(coord: HexCoord, size: number): { x: number; y: number } {
  const x = size * (Math.sqrt(3) * coord.q + (Math.sqrt(3) / 2) * coord.r);
  const y = size * ((3 / 2) * coord.r);
  return { x, y };
}

export function pixelToHex(x: number, y: number, size: number): HexCoord {
  const q = ((Math.sqrt(3) / 3) * x - (1 / 3) * y) / size;
  const r = ((2 / 3) * y) / size;
  return hexRound(q, r);
}

// --- Pointy-top hex corners ---

export const HEX_CORNERS_POINTY = (function () {
  const corners: Array<{ dx: number; dy: number }> = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 180) * (60 * i - 30);
    corners.push({ dx: Math.cos(angle), dy: Math.sin(angle) });
  }
  return corners;
})();

// --- Map-aware helpers (branch on map.wrapsHorizontally and clip to map bounds) ---

export interface MapBounds {
  width: number;
  height: number;
  wrapsHorizontally?: boolean;
  tiles?: Readonly<Record<string, unknown>>;
}

export function isInMapBounds(map: MapBounds, coord: HexCoord): boolean {
  if (
    coord.r >= 0
    && coord.r < map.height
    && (Boolean(map.wrapsHorizontally) || (coord.q >= 0 && coord.q < map.width))
  ) {
    return true;
  }
  return map.tiles !== undefined && map.tiles[hexKey(coord)] !== undefined;
}

export function mapDistance(map: Pick<MapBounds, 'width' | 'wrapsHorizontally'>, a: HexCoord, b: HexCoord): number {
  return map.wrapsHorizontally ? wrappedHexDistance(a, b, map.width) : hexDistance(a, b);
}

export function mapNeighbors(map: MapBounds, coord: HexCoord): HexCoord[] {
  const raw = map.wrapsHorizontally ? getWrappedHexNeighbors(coord, map.width) : hexNeighbors(coord);
  return raw.filter(c => isInMapBounds(map, c));
}

/** Enumerate in-bounds hex edges, preserving directions that wrap to the same neighbor. */
export function mapNeighborEdges(map: MapBounds, coord: HexCoord): Array<{ neighbor: HexCoord; direction: number }> {
  const edges: Array<{ neighbor: HexCoord; direction: number }> = [];
  for (const [direction, rawNeighbor] of hexNeighbors(coord).entries()) {
    const neighbor = map.wrapsHorizontally ? wrapHexCoord(rawNeighbor, map.width) : rawNeighbor;
    if (map.wrapsHorizontally && map.width === 1 && neighbor.r === coord.r) continue;
    if (isInMapBounds(map, neighbor)) edges.push({ neighbor, direction });
  }
  return edges;
}

export function mapHexesInRange(map: MapBounds, center: HexCoord, range: number): HexCoord[] {
  const raw = map.wrapsHorizontally ? getWrappedHexesInRange(center, range, map.width) : hexesInRange(center, range);
  return raw.filter(c => isInMapBounds(map, c));
}

/** Tiles one search may reach. Enough to go round any wall within an actor's sense or leash radius. */
const ROUTE_MAX_VISITED = 256;

/**
 * The first step of a shortest open route from `from` to `goal`, or to a tile beside it when the goal itself is closed
 * (an occupied target). Null when no such route is found within the budget.
 *
 * A world actor asks this before stepping to whichever neighbor is nearest in a straight line: on its own that rule
 * undoes the first step of every detour, so the actor walked A, B, A round after round (#2301). Neighbors are tried
 * nearest the goal first, so on open ground the answer is the straight-line step.
 */
export function firstStepOnOpenRoute(
  map: MapBounds,
  from: HexCoord,
  goal: HexCoord,
  isOpen: (coord: HexCoord) => boolean,
): HexCoord | null {
  const arrival = isOpen(goal) ? 0 : 1;
  if (mapDistance(map, from, goal) <= arrival) return null;
  const nearestFirst = (coord: HexCoord): HexCoord[] => mapNeighbors(map, coord)
    .map(next => ({ next, distance: mapDistance(map, next, goal) }))
    .sort((a, b) => a.distance - b.distance || a.next.q - b.next.q || a.next.r - b.next.r)
    .map(entry => entry.next);

  const visited = new Set<string>([hexKey(from)]);
  const queue: Array<{ coord: HexCoord; firstStep: HexCoord | null }> = [{ coord: from, firstStep: null }];
  for (let head = 0; head < queue.length && visited.size < ROUTE_MAX_VISITED; head++) {
    const current = queue[head];
    if (!current) break;
    for (const next of nearestFirst(current.coord)) {
      const key = hexKey(next);
      if (visited.has(key) || !isOpen(next)) continue;
      const firstStep = current.firstStep ?? next;
      if (mapDistance(map, next, goal) <= arrival) return firstStep;
      visited.add(key);
      queue.push({ coord: next, firstStep });
    }
  }
  return null;
}

/** A detached copy holding only the axial coordinate. */
export function copyCoord(coord: HexCoord): HexCoord {
  return { q: coord.q, r: coord.r };
}

/** The coordinate as this map stores it: wrapped horizontally when the map wraps, copied otherwise. */
export function canonicalMapCoord(map: Pick<MapBounds, 'width' | 'wrapsHorizontally'>, coord: HexCoord): HexCoord {
  return map.wrapsHorizontally ? wrapHexCoord(coord, map.width) : { ...coord };
}
