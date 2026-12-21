import { fc } from '@fast-check/vitest';
import {
  hexKey,
  parseHexKey,
  pixelToHex,
  hexToPixel,
  wrapHexCoord,
  mapDistance,
  mapNeighborEdges,
  mapNeighbors,
  mapHexesInRange,
  isInMapBounds,
} from '@/systems/hex-utils';
import {
  hexNeighbors,
  hexDistance,
  getWrappedHexNeighbors,
  getWrappedHexesInRange,
  hexRing,
  hexesInRange,
  wrappedHexDistance,
} from '@/systems/deterministic-hex-plane';
import type { GameMap } from '@/core/types';

function makeMap(width: number, wrapsHorizontally: boolean): GameMap {
  return { width, height: 10, tiles: {}, wrapsHorizontally, rivers: [] };
}

describe('hexKey / parseHexKey', () => {
  it('converts coord to string key and back', () => {
    expect(hexKey({ q: 3, r: -2 })).toBe('3,-2');
    expect(parseHexKey('3,-2')).toEqual({ q: 3, r: -2 });
  });

  it('throws on incomplete hex keys (#1987)', () => {
    expect(() => parseHexKey('3')).toThrow('Incomplete hex key: 3');
    expect(() => parseHexKey('')).toThrow('Incomplete hex key: ');
  });
});

describe('hexNeighbors', () => {
  it('returns 6 neighbors for a hex', () => {
    const neighbors = hexNeighbors({ q: 0, r: 0 });
    expect(neighbors).toHaveLength(6);
    expect(neighbors).toContainEqual({ q: 1, r: 0 });
    expect(neighbors).toContainEqual({ q: 0, r: 1 });
    expect(neighbors).toContainEqual({ q: -1, r: 1 });
  });
});

describe('hexDistance', () => {
  it('returns 0 for same hex', () => {
    expect(hexDistance({ q: 0, r: 0 }, { q: 0, r: 0 })).toBe(0);
  });

  it('returns 1 for adjacent hexes', () => {
    expect(hexDistance({ q: 0, r: 0 }, { q: 1, r: 0 })).toBe(1);
  });

  it('calculates correct distance', () => {
    expect(hexDistance({ q: 0, r: 0 }, { q: 3, r: -1 })).toBe(3);
  });
});

describe('hexRing', () => {
  it('returns center for radius 0', () => {
    const ring = hexRing({ q: 0, r: 0 }, 0);
    expect(ring).toEqual([{ q: 0, r: 0 }]);
  });

  it('returns 6 hexes for radius 1', () => {
    const ring = hexRing({ q: 0, r: 0 }, 1);
    expect(ring).toHaveLength(6);
  });

  it('returns 12 hexes for radius 2', () => {
    const ring = hexRing({ q: 0, r: 0 }, 2);
    expect(ring).toHaveLength(12);
  });
});

describe('hexesInRange', () => {
  it('returns 1 hex for range 0', () => {
    const hexes = hexesInRange({ q: 0, r: 0 }, 0);
    expect(hexes).toHaveLength(1);
  });

  it('returns 7 hexes for range 1', () => {
    const hexes = hexesInRange({ q: 0, r: 0 }, 1);
    expect(hexes).toHaveLength(7);
  });

  it('returns 19 hexes for range 2', () => {
    const hexes = hexesInRange({ q: 0, r: 0 }, 2);
    expect(hexes).toHaveLength(19);
  });
});

describe('hexToPixel / pixelToHex', () => {
  it('round-trips through pixel conversion', () => {
    const coord = { q: 5, r: 3 };
    const size = 32;
    const pixel = hexToPixel(coord, size);
    const back = pixelToHex(pixel.x, pixel.y, size);
    expect(back).toEqual(coord);
  });

  it('origin hex maps to near origin pixel', () => {
    const pixel = hexToPixel({ q: 0, r: 0 }, 32);
    expect(pixel.x).toBeCloseTo(0, 0);
    expect(pixel.y).toBeCloseTo(0, 0);
  });
});

describe('wrapped metric (#1986)', () => {
  const point = fc.record({ q: fc.integer({ min: -500, max: 500 }), r: fc.integer({ min: -80, max: 80 }) });

  it('is a metric on columns modulo the width', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 120 }), point, point, point, (width, a, b, c) => {
      const d = wrappedHexDistance(a, b, width);
      expect(d).toBe(wrappedHexDistance(b, a, width));
      expect(d === 0).toBe(a.r === b.r && (a.q - b.q) % width === 0);
      expect(d).toBeLessThanOrEqual(wrappedHexDistance(a, c, width) + wrappedHexDistance(c, b, width));
      expect(d).toBe(wrappedHexDistance({ ...a, q: a.q + width }, b, width));
    }), { seed: 1986, numRuns: 400 });
  });

  it('returns only distinct neighbours at distance one', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 80 }), point, (width, a) => {
      const neighbors = getWrappedHexNeighbors(a, width);
      expect(new Set(neighbors.map(hexKey)).size).toBe(width === 1 ? 2 : width === 2 ? 5 : 6);
      for (const b of neighbors) expect(wrappedHexDistance(a, b, width)).toBe(1);
    }), { seed: 1986 });
  });

  it('does not connect a single-column tile to itself across the seam', () => {
    const map = makeMap(1, true);
    const a = { q: 0, r: 2 };
    expect(mapNeighbors(map, a)).toHaveLength(2);
    expect(mapNeighborEdges(map, a).some(edge => edge.neighbor.r === a.r)).toBe(false);
    expect(wrappedHexDistance({ q: 1, r: 0 }, { q: -1, r: 0 }, 1)).toBe(0);
  });

  it('normalizes negative multiples to canonical positive zero', () => {
    expect(wrapHexCoord({ q: -4, r: 0 }, 4).q).toBe(0);
  });
});

describe('wrapHexCoord', () => {
  it('wraps q coordinate when exceeding map width', () => {
    const wrapped = wrapHexCoord({ q: 31, r: 0 }, 30);
    expect(wrapped.q).toBe(1);
  });

  it('wraps negative q coordinate', () => {
    const wrapped = wrapHexCoord({ q: -1, r: 0 }, 30);
    expect(wrapped.q).toBe(29);
  });

  it('does not wrap r coordinate', () => {
    const wrapped = wrapHexCoord({ q: 5, r: 35 }, 30);
    expect(wrapped.r).toBe(35);
  });

  it('leaves valid coordinates unchanged', () => {
    const wrapped = wrapHexCoord({ q: 15, r: 10 }, 30);
    expect(wrapped).toEqual({ q: 15, r: 10 });
  });
});

describe('wrapped hex helpers', () => {
  it('treats horizontal wrap neighbors as adjacent', () => {
    const neighbors = getWrappedHexNeighbors({ q: 0, r: 0 }, 5);
    expect(neighbors).toContainEqual({ q: 4, r: 0 });
    expect(neighbors).toContainEqual({ q: 4, r: 1 });
  });

  it('uses the wrapped distance across horizontal seams', () => {
    expect(wrappedHexDistance({ q: 0, r: 0 }, { q: 4, r: 0 }, 5)).toBe(1);
    expect(wrappedHexDistance({ q: 0, r: 0 }, { q: 3, r: 0 }, 5)).toBe(2);
  });

  it('wraps every coordinate in a range through the horizontal seam', () => {
    const range = getWrappedHexesInRange({ q: 0, r: 1 }, 1, 5);

    expect(range).toContainEqual({ q: 4, r: 1 });
    expect(range).toContainEqual({ q: 4, r: 2 });
    expect(range).toContainEqual({ q: 0, r: 1 });
    expect(range).toContainEqual({ q: 1, r: 0 });
  });

  it('deduplicates wrapped range coordinates using canonical keys', () => {
    const range = getWrappedHexesInRange({ q: 0, r: 1 }, 3, 5);
    const keys = range.map(hexKey);

    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every(key => Number(key.split(',')[0]) >= 0)).toBe(true);
    expect(keys.every(key => Number(key.split(',')[0]) < 5)).toBe(true);
  });
});

describe('map-aware helpers', () => {
  it('mapDistance uses raw distance on a non-wrapping map', () => {
    const map = makeMap(30, false);
    expect(mapDistance(map, { q: 0, r: 5 }, { q: 29, r: 5 })).toBe(29);
  });

  it('mapDistance uses wrapped distance on a wrapping map', () => {
    const map = makeMap(30, true);
    expect(mapDistance(map, { q: 0, r: 5 }, { q: 29, r: 5 })).toBe(1);
  });

  it('isInMapBounds rejects out-of-bounds rows and non-wrapping columns', () => {
    const flat = makeMap(5, false);
    expect(isInMapBounds(flat, { q: 0, r: 0 })).toBe(true);
    expect(isInMapBounds(flat, { q: 4, r: 9 })).toBe(true);
    expect(isInMapBounds(flat, { q: -1, r: 0 })).toBe(false);
    expect(isInMapBounds(flat, { q: 5, r: 0 })).toBe(false);
    expect(isInMapBounds(flat, { q: 0, r: -1 })).toBe(false);
    expect(isInMapBounds(flat, { q: 0, r: 10 })).toBe(false);

    const wrapping = makeMap(5, true);
    expect(isInMapBounds(wrapping, { q: 0, r: -1 })).toBe(false);
    expect(isInMapBounds(wrapping, { q: 0, r: 10 })).toBe(false);
    expect(isInMapBounds(wrapping, { q: 4, r: 0 })).toBe(true);
  });

  it('mapNeighbors clips to map bounds on a non-wrapping map', () => {
    const map = makeMap(30, false);
    const neighbors = mapNeighbors(map, { q: 0, r: 0 });
    expect(neighbors).not.toContainEqual({ q: -1, r: 0 });
    expect(neighbors.every(n => n.q >= 0 && n.q < 30 && n.r >= 0 && n.r < 10)).toBe(true);
  });

  it('mapNeighbors wraps across the seam and clips vertical bounds on a wrapping map', () => {
    const map = makeMap(5, true);
    const neighbors = mapNeighbors(map, { q: 0, r: 0 });
    expect(neighbors).toContainEqual({ q: 4, r: 0 });
    expect(neighbors.every(n => n.q >= 0 && n.q < 5 && n.r >= 0 && n.r < 10)).toBe(true);
  });

  it('mapNeighborEdges keeps both directions on a narrow wrapped map and clips the top edge', () => {
    expect(mapNeighborEdges(makeMap(2, true), { q: 0, r: 0 })).toEqual([
      { neighbor: { q: 1, r: 0 }, direction: 0 },
      { neighbor: { q: 1, r: 0 }, direction: 3 },
      { neighbor: { q: 1, r: 1 }, direction: 4 },
      { neighbor: { q: 0, r: 1 }, direction: 5 },
    ]);
  });

  it('mapNeighborEdges keeps vertical neighbors on a width-1 wrapped map while excluding same-row self-loops (#1987)', () => {
    const edges = mapNeighborEdges(makeMap(1, true), { q: 0, r: 1 });
    expect(edges.every(e => e.neighbor.r !== 1)).toBe(true);
    expect(edges.some(e => e.neighbor.r === 0)).toBe(true);
    expect(edges.some(e => e.neighbor.r === 2)).toBe(true);
  });

  it('mapHexesInRange clips to map bounds on a non-wrapping map', () => {
    const map = makeMap(30, false);
    const range = mapHexesInRange(map, { q: 0, r: 0 }, 1);
    expect(range).not.toContainEqual({ q: -1, r: 0 });
    expect(range.every(c => c.q >= 0 && c.q < 30 && c.r >= 0 && c.r < 10)).toBe(true);
  });

  it('mapHexesInRange wraps across the seam and clips vertical bounds on a wrapping map', () => {
    const map = makeMap(5, true);
    const range = mapHexesInRange(map, { q: 0, r: 0 }, 1);
    expect(range).toContainEqual({ q: 4, r: 0 });
    expect(range.every(c => c.q >= 0 && c.q < 5 && c.r >= 0 && c.r < 10)).toBe(true);
  });
});
