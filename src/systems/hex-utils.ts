import type { HexCoord } from '@/core/types/hex';

// --- Key conversion ---

export function hexKey(coord: HexCoord): string {
  return `${coord.q},${coord.r}`;
}

export function parseHexKey(key: string): HexCoord {
  const [q, r] = key.split(',').map(Number);
  return { q, r };
}

// --- Neighbors ---

const DIRECTIONS: HexCoord[] = [
  { q: 1, r: 0 },
  { q: 1, r: -1 },
  { q: 0, r: -1 },
  { q: -1, r: 0 },
  { q: -1, r: 1 },
  { q: 0, r: 1 },
];

export function hexNeighbors(coord: HexCoord): HexCoord[] {
  return DIRECTIONS.map(d => ({ q: coord.q + d.q, r: coord.r + d.r }));
}

// --- Distance ---

export function hexDistance(a: HexCoord, b: HexCoord): number {
  const dq = a.q - b.q;
  const dr = a.r - b.r;
  return Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr));
}

// --- Ring and Range ---

export function hexRing(center: HexCoord, radius: number): HexCoord[] {
  if (radius === 0) return [{ ...center }];

  const results: HexCoord[] = [];
  let current: HexCoord = {
    q: center.q + DIRECTIONS[4].q * radius,
    r: center.r + DIRECTIONS[4].r * radius,
  };

  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < radius; j++) {
      results.push({ ...current });
      current = {
        q: current.q + DIRECTIONS[i].q,
        r: current.r + DIRECTIONS[i].r,
      };
    }
  }

  return results;
}

export function hexesInRange(center: HexCoord, range: number): HexCoord[] {
  const results: HexCoord[] = [];
  for (let q = -range; q <= range; q++) {
    for (let r = Math.max(-range, -q - range); r <= Math.min(range, -q + range); r++) {
      results.push({ q: center.q + q, r: center.r + r });
    }
  }
  return results;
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

function hexRound(qf: number, rf: number): HexCoord {
  const sf = -qf - rf;
  let q = Math.round(qf);
  let r = Math.round(rf);
  const s = Math.round(sf);

  const qDiff = Math.abs(q - qf);
  const rDiff = Math.abs(r - rf);
  const sDiff = Math.abs(s - sf);

  if (qDiff > rDiff && qDiff > sDiff) {
    q = -r - s;
  } else if (rDiff > sDiff) {
    r = -q - s;
  }

  return { q, r };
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

// --- Wrapping ---

export function wrapHexCoord(coord: HexCoord, mapWidth: number): HexCoord {
  let q = coord.q % mapWidth;
  if (q < 0) q += mapWidth;
  return { q: q === 0 ? 0 : q, r: coord.r };
}

export function getWrappedHexNeighbors(coord: HexCoord, mapWidth: number): HexCoord[] {
  const deduped = new Map<string, HexCoord>();
  for (const neighbor of hexNeighbors(coord)) {
    const wrapped = wrapHexCoord(neighbor, mapWidth);
    if (mapWidth === 1 && wrapped.r === coord.r) continue;
    deduped.set(hexKey(wrapped), wrapped);
  }
  return Array.from(deduped.values());
}

export function getWrappedHexesInRange(center: HexCoord, range: number, mapWidth: number): HexCoord[] {
  const deduped = new Map<string, HexCoord>();
  for (const coord of hexesInRange(center, range)) {
    const wrapped = wrapHexCoord(coord, mapWidth);
    deduped.set(hexKey(wrapped), wrapped);
  }
  return Array.from(deduped.values());
}

export function wrappedHexDistance(a: HexCoord, b: HexCoord, mapWidth: number): number {
  // Reduce relative displacement first. The two representatives bracketing
  // zero suffice because axial distance is minimal on the interval from 0 to -dr.
  const dq = (a.q - b.q) % mapWidth;
  const dr = a.r - b.r;
  const other = dq < 0 ? dq + mapWidth : dq - mapWidth;
  return Math.max(Math.abs(dr), Math.min(
    Math.max(Math.abs(dq), Math.abs(dq + dr)),
    Math.max(Math.abs(other), Math.abs(other + dr)),
  ));
}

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

// --- Line of sight ---

export function hexLineTo(a: HexCoord, b: HexCoord): HexCoord[] {
  const dist = hexDistance(a, b);
  if (dist === 0) return [{ ...a }];

  const results: HexCoord[] = [];
  for (let i = 0; i <= dist; i++) {
    const t = i / dist;
    const q = a.q + (b.q - a.q) * t;
    const r = a.r + (b.r - a.r) * t;
    results.push(hexRound(q, r));
  }
  return results;
}
