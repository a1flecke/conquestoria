import type { Draft } from '@/kernel/immutability';
import { describe, expect, it } from 'vitest';
import type { GameMap } from '@/core/types';
import type { VisibilityMap } from '@/domain/visibility/visibility.types';
import { resolveTilePresentationForViewer, terrainTransitionEdges } from '@/application/view-models/tile-presentation';

const liveTile = {
  coord: { q: 0, r: 0 },
  terrain: 'forest',
  elevation: 'lowland',
  resource: 'deer',
  improvement: 'none',
  owner: 'ai-1',
  improvementTurnsLeft: 0,
  hasRiver: false,
  wonder: null,
} as const;

const map = { width: 4, height: 3, wrapsHorizontally: true, tiles: { '0,0': liveTile }, rivers: [] } as unknown as GameMap;

describe('tile-presentation', () => {
  it('returns live tile presentation for visible tiles', () => {
    const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'visible' } };

    expect(resolveTilePresentationForViewer(map, visibility, { q: 0, r: 0 })).toMatchObject({
      kind: 'live',
      tile: liveTile,
    });
  });

  it('returns last-seen presentation for fogged tiles', () => {
    const visibility: Draft<VisibilityMap> = {
      tiles: { '0,0': 'fog' },
      lastSeen: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'farm',
          improvementTurnsLeft: 0,
          owner: 'player',
          hasRiver: true,
          wonder: null,
        },
      },
    };

    expect(resolveTilePresentationForViewer(map, visibility, { q: 0, r: 0 })).toMatchObject({
      kind: 'last-seen',
      tile: expect.objectContaining({ terrain: 'plains', owner: 'player', improvement: 'farm' }),
    });
  });

  it('returns unknown fog when an old save has no last-seen snapshot', () => {
    const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'fog' } };

    expect(resolveTilePresentationForViewer(map, visibility, { q: 0, r: 0 })).toMatchObject({
      kind: 'unknown-fog',
      tile: expect.objectContaining({ terrain: 'grassland', owner: null, resource: null }),
    });
  });

  it('canonicalizes wrapped render coordinates before visibility lookup', () => {
    const visibility: Draft<VisibilityMap> = {
      tiles: { '0,0': 'fog' },
      lastSeen: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'desert',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          improvementTurnsLeft: 0,
          owner: null,
          hasRiver: false,
          wonder: null,
        },
      },
    };

    expect(resolveTilePresentationForViewer(map, visibility, { q: 4, r: 0 })).toMatchObject({
      kind: 'last-seen',
      tile: expect.objectContaining({ terrain: 'desert' }),
    });
  });
});

it('uses remembered terrain across a wrap edge and ignores the same edge while unexplored', () => {
  const coast = { ...liveTile, terrain: 'coast' } as const;
  const neighbor = { ...liveTile, coord: { q: 3, r: 0 } };
  const terrainMap = { ...map, tiles: { '0,0': coast, '3,0': { ...neighbor, terrain: 'ocean' as const } } };
  const visibility: Draft<VisibilityMap> = {
    tiles: { '0,0': 'visible', '3,0': 'fog' },
    lastSeen: { '3,0': neighbor },
  };

  expect(terrainTransitionEdges(terrainMap, visibility, coast, 'live')).toEqual([{ corner: 3, kind: 'shore' }]);
  visibility.tiles['3,0'] = 'unexplored';
  expect(terrainTransitionEdges(terrainMap, visibility, coast, 'live')).toEqual([]);
  expect(terrainTransitionEdges(terrainMap, visibility, coast, 'unknown-fog')).toEqual([]);
});

it('places the shelf on all six sides of a charted shallow, including a marshy shore', () => {
  const center = { ...liveTile, coord: { q: 1, r: 1 }, terrain: 'coast' as const };
  const neighbors = [
    { q: 2, r: 1 }, { q: 2, r: 0 }, { q: 1, r: 0 },
    { q: 0, r: 1 }, { q: 0, r: 2 }, { q: 1, r: 2 },
  ];
  const keys = neighbors.map(({ q, r }) => `${q},${r}`);
  const tiles = { ...Object.fromEntries(keys.map((key, i) => [
    key, { ...liveTile, coord: neighbors[i]!, terrain: i === 4 ? 'swamp' as const : 'forest' as const },
  ])), '1,1': center };
  const terrainMap: GameMap = { ...map, tiles };
  const visibility: VisibilityMap = { tiles: {
    ...Object.fromEntries(keys.map(key => [key, 'visible' as const])), '1,1': 'visible',
  } };

  expect(terrainTransitionEdges(terrainMap, visibility, center, 'live')).toEqual([
    { corner: 0, kind: 'shore' }, { corner: 5, kind: 'shore' }, { corner: 4, kind: 'shore' },
    { corner: 3, kind: 'shore' }, { corner: 2, kind: 'marsh' }, { corner: 1, kind: 'shore' },
  ]);
});

it.each([
  ['tundra', 'snow', 'snowline'],
  ['coast', 'swamp', 'marsh'],
  ['hills', 'volcanic', 'volcanic-foothills'],
] as const)('blends charted %s beside %s across the wrap boundary', (terrain, adjacent, kind) => {
  const tile = { ...liveTile, terrain };
  const neighbor = { ...liveTile, coord: { q: 3, r: 0 }, terrain: adjacent };
  const terrainMap = { ...map, tiles: { '0,0': tile, '3,0': neighbor } };
  const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'visible', '3,0': 'visible' } };
  const edge = { corner: 3, kind };

  expect(terrainTransitionEdges(terrainMap, visibility, tile, 'live')).toEqual([edge]);
  expect(terrainTransitionEdges({ ...terrainMap, wrapsHorizontally: false }, visibility, tile, 'live')).toEqual([]);
  visibility.tiles['3,0'] = 'unexplored';
  expect(terrainTransitionEdges(terrainMap, visibility, tile, 'live')).toEqual([]);

  // The current map and the old save disagree. Only the viewer with the
  // remembered neighbor may see the transition on the fogged terrain.
  const changedMap = { ...terrainMap, tiles: { '0,0': tile, '3,0': { ...neighbor, terrain: 'ocean' as const } } };
  visibility.tiles = { '0,0': 'fog', '3,0': 'fog' };
  expect(terrainTransitionEdges(changedMap, visibility, tile, 'last-seen')).toEqual([]);
  visibility.lastSeen = { '3,0': neighbor };
  expect(terrainTransitionEdges(changedMap, visibility, tile, 'last-seen')).toEqual([edge]);
  expect(terrainTransitionEdges(changedMap, visibility, tile, 'unknown-fog')).toEqual([]);
});

describe('tile-presentation hasRail', () => {
  const railMap = {
    width: 4,
    height: 3,
    wrapsHorizontally: false,
    rivers: [],
    tiles: { '0,0': { ...liveTile, hasRoad: true, owner: 'ai-1' } },
  } as unknown as GameMap;

  it('live tile resolves hasRail true when the owner has completed railway-expansion', () => {
    const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'visible' } };
    const result = resolveTilePresentationForViewer(railMap, visibility, { q: 0, r: 0 }, {
      'ai-1': ['railway-expansion'],
    });
    expect(result.hasRail).toBe(true);
  });

  it('live tile resolves hasRail false when the owner lacks railway-expansion (negative)', () => {
    const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'visible' } };
    const result = resolveTilePresentationForViewer(railMap, visibility, { q: 0, r: 0 }, {
      'ai-1': ['road-building'],
    });
    expect(result.hasRail).toBe(false);
  });

  it('last-seen tile reads the frozen hasRail snapshot rather than re-deriving from live tech state (negative)', () => {
    const visibility: Draft<VisibilityMap> = {
      tiles: { '0,0': 'fog' },
      lastSeen: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          improvementTurnsLeft: 0,
          owner: 'ai-1',
          hasRiver: false,
          wonder: null,
          hasRoad: true,
          hasRail: false,
        },
      },
    };
    // Rival has since completed railway-expansion, but the viewer hasn't re-observed the tile.
    const result = resolveTilePresentationForViewer(railMap, visibility, { q: 0, r: 0 }, {
      'ai-1': ['railway-expansion'],
    });
    expect(result.hasRail).toBe(false);
  });
});
