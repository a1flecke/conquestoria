import { describe, expect, it } from 'vitest';
import { mapResourceOutpostKeys, mapTileCoordKeys, mapTileKeys, withMapTileKeyCache } from '@/systems/map-tile-keys';
import { hexKey, parseHexKey } from '@/systems/hex-utils';
import { runCompletedRound } from '@/core/completed-round-orchestrator';
import { EventBus } from '@/core/event-bus';
import { createNewGame } from '@/core/game-state';

function tileRecord(): Record<string, { coord: { q: number; r: number } }> {
  const tiles: Record<string, { coord: { q: number; r: number } }> = {};
  for (let r = 0; r < 4; r++) for (let q = 0; q < 5; q++) tiles[`${q},${r}`] = { coord: { q, r } };
  return tiles;
}

describe('mapTileKeys (#1934)', () => {
  it('lists the keys in for…in order', () => {
    const tiles = tileRecord();
    const forIn: string[] = [];
    for (const key in tiles) forIn.push(key);
    expect(mapTileKeys(tiles)).toEqual(forIn);
    expect(withMapTileKeyCache(() => mapTileKeys(tiles))).toEqual(forIn);
  });

  it('saves nothing outside a round: a key added later is listed', () => {
    const tiles = tileRecord();
    const before = mapTileKeys(tiles);
    tiles['9,9'] = { coord: { q: 9, r: 9 } };
    expect(mapTileKeys(tiles)).not.toBe(before);
    expect(mapTileKeys(tiles)).toContain('9,9');
  });

  it('inside a round, lists each record once and a copied record separately', () => {
    const tiles = tileRecord();
    withMapTileKeyCache(() => {
      const first = mapTileKeys(tiles);
      expect(mapTileKeys(tiles)).toBe(first);
      expect(withMapTileKeyCache(() => mapTileKeys(tiles))).toBe(first);
      const copy = { ...tiles, '9,9': { coord: { q: 9, r: 9 } } };
      expect(mapTileKeys(copy)).toContain('9,9');
      expect(mapTileKeys(tiles)).not.toContain('9,9');
    });
    // The saved lists end with the round.
    tiles['9,9'] = { coord: { q: 9, r: 9 } };
    expect(mapTileKeys(tiles)).toContain('9,9');
  });

  it('a completed round runs its phases with the saved lists, and drops them when it ends', () => {
    const state = createNewGame(undefined, 'map-tile-keys-round', 'small');
    const seen: Array<readonly string[]> = [];
    const look = (current: typeof state) => {
      seen.push(mapTileKeys(current.map.tiles), mapTileKeys(current.map.tiles));
      return current;
    };
    const result = runCompletedRound(state, new EventBus(), { improvements: look, majors: look, world: look });
    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(6);
    for (const keys of seen) expect(keys).toBe(seen[0]);
    expect(mapTileKeys(state.map.tiles)).not.toBe(seen[0]);
  });
});

describe('mapTileCoordKeys (#1934)', () => {
  type Tile = { coord?: { q: number; r: number } };
  const expected = (key: string, tile: Tile) => hexKey(tile.coord ?? parseHexKey(key));
  const walk = (tiles: Record<string, Tile>) => {
    const keys = mapTileKeys(tiles);
    const coordKey = mapTileCoordKeys(tiles);
    return keys.map((key, index) => coordKey(index, key, tiles[key]!));
  };

  it('answers hexKey(tile.coord ?? parseHexKey(key)) inside and outside a round', () => {
    const tiles: Record<string, Tile> = tileRecord();
    tiles['7,7'] = {};
    tiles['8,8'] = { coord: { q: 1, r: 2 } };
    const want = Object.keys(tiles).map(key => expected(key, tiles[key]!));
    expect(walk(tiles)).toEqual(want);
    withMapTileKeyCache(() => {
      expect(walk(tiles)).toEqual(want);
      expect(walk(tiles)).toEqual(want);
    });
  });

  it('keys a replaced tile from its new coordinate within the same round', () => {
    const tiles: Record<string, Tile> = tileRecord();
    withMapTileKeyCache(() => {
      expect(walk(tiles)[0]).toBe('0,0');
      tiles['0,0'] = { coord: { q: 3, r: 1 } };
      expect(walk(tiles)[0]).toBe('3,1');
      tiles['0,0'] = {};
      expect(walk(tiles)[0]).toBe('0,0');
      tiles['0,0'] = { coord: { q: 0, r: 0 } };
      expect(walk(tiles)[0]).toBe('0,0');
    });
  });
});

describe('mapResourceOutpostKeys (#1956)', () => {
  it('caches only resource_outpost keys per tiles record inside withMapTileKeyCache and tracks new records', () => {
    const tiles: Record<string, { improvement?: string }> = {
      '0,0': { improvement: 'none' },
      '1,0': { improvement: 'farm' },
      '2,0': { improvement: 'resource_outpost' },
      '3,0': { improvement: 'mine' },
    };

    expect(mapResourceOutpostKeys(tiles)).toEqual(Object.keys(tiles));

    withMapTileKeyCache(() => {
      const first = mapResourceOutpostKeys(tiles);
      const second = mapResourceOutpostKeys(tiles);
      expect(first).toEqual(['2,0']);
      expect(second).toBe(first);

      const updated = { ...tiles, '3,0': { improvement: 'resource_outpost' } };
      expect(mapResourceOutpostKeys(updated)).toEqual(['2,0', '3,0']);
    });
  });
});
