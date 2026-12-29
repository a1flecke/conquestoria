import { describe, expect, it } from 'vitest';
import type { TerrainType } from '@/core/types';
import { sailingSteps } from '@/engine/ai/ai-known-sea';
import { createMicroBoard, type MicroBoardOptions } from '../../helpers/micro-board';
import { at } from './puzzles/puzzle-harness';

/** A strip of water along r = 2, with `ocean` where a hull must be ocean-going, and land all around. */
function strait(length: number, ocean: number[] = [], options: MicroBoardOptions = {}) {
  const water = Object.fromEntries(Array.from({ length }, (_, q) => [`${q},2`, { terrain: (ocean.includes(q) ? 'ocean' : 'coast') as TerrainType }]));
  return createMicroBoard({ width: 10, height: 5, tiles: water, ...options }).map;
}

describe('the way over water (#2308)', () => {
  it('counts the steps from the nearest start, and stops at the shore', () => {
    const steps = sailingSteps(strait(8), 'transport', [at(0, 2), at(7, 2)]);
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(q => steps.get(`${q},2`))).toEqual([0, 1, 2, 3, 3, 2, 1, 0]);
    expect(steps.size).toBe(8);
  });

  it('sails out of a port, which stands on land', () => {
    const steps = sailingSteps(strait(4), 'transport', [at(4, 2)]);
    expect(steps.get('3,2')).toBe(1);
    expect(steps.get('5,2')).toBeUndefined();
  });

  it('keeps a coastal hull out of the open ocean', () => {
    const map = strait(8, [3, 4]);
    expect(sailingSteps(map, 'galley', [at(0, 2)]).get('7,2')).toBeUndefined();
    expect(sailingSteps(map, 'galleon', [at(0, 2)]).get('7,2')).toBe(7);
  });

  it('ends where the known map ends', () => {
    const map = strait(8);
    const { '4,2': _unseen, ...tiles } = map.tiles;
    const steps = sailingSteps({ ...map, tiles }, 'transport', [at(0, 2)]);
    expect(steps.get('3,2')).toBe(3);
    expect(steps.get('5,2')).toBeUndefined();
  });

  it('tie-breaks equidistant sea targets deterministically by coordinates regardless of input order', async () => {
    const { nearestSeaTarget } = await import('@/engine/ai/ai-known-sea');
    const map = strait(8);
    const origin = at(3, 2);
    const forward = nearestSeaTarget(map, origin, [[{ position: at(5, 2) }, { position: at(1, 2) }]]);
    const reversed = nearestSeaTarget(map, origin, [[{ position: at(1, 2) }, { position: at(5, 2) }]]);
    expect(forward).toEqual({ position: at(1, 2) });
    expect(reversed).toEqual({ position: at(1, 2) });
  });
});
