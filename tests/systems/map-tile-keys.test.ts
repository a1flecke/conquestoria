import { describe, expect, it } from 'vitest';
import { mapTileKeys, withMapTileKeyCache } from '@/systems/map-tile-keys';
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
