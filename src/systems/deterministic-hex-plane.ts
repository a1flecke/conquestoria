import type { HexCoord } from '@/core/types/hex';

// Unbounded geometry. Gameplay must go through hex-utils for topology and bounds.
export function hexKey(coord: HexCoord): string {
  return `${coord.q},${coord.r}`;
}

// --- Neighbors ---

const DIRECTIONS = [
  { q: 1, r: 0 },
  { q: 1, r: -1 },
  { q: 0, r: -1 },
  { q: -1, r: 0 },
  { q: -1, r: 1 },
  { q: 0, r: 1 },
] as const satisfies readonly HexCoord[];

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

  for (const direction of DIRECTIONS) {
    for (let j = 0; j < radius; j++) {
      results.push({ ...current });
      current = {
        q: current.q + direction.q,
        r: current.r + direction.r,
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

export function hexRound(qf: number, rf: number): HexCoord {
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
