import { describe, expect, it } from 'vitest';
import type { GameMap, TerrainType, Unit } from '@/core/types';
import { findNearestDockingShore, findRegionCrossings, waterNavigableBy } from '@/engine/ai/ai-amphibious-routing';
import { hexKey } from '@/kernel/hex-utils';

/** A flat map. Only the tiles listed exist -- matches ai-expansion-sites.test.ts's `knownMap` convention. */
function testMap(
  tiles: Array<{ q: number; r: number; terrain: TerrainType; regionKey?: string }>,
): GameMap {
  return {
    width: 40,
    height: 40,
    wrapsHorizontally: false,
    rivers: [],
    tiles: Object.fromEntries(tiles.map(t => [
      hexKey({ q: t.q, r: t.r }),
      {
        coord: { q: t.q, r: t.r },
        terrain: t.terrain,
        elevation: 0,
        resource: null,
        improvement: null,
        owner: null,
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
        regionKey: t.regionKey,
      },
    ])),
  } as unknown as GameMap;
}

describe('findRegionCrossings', () => {
  it('finds a one-hop sea crossing with the correct embark/disembark tiles and distance', () => {
    // origin (0,0) -- coast(1,0) -- coast(2,0) -- target(3,0)
    const map = testMap([
      { q: 0, r: 0, terrain: 'grassland', regionKey: 'origin' },
      { q: 1, r: 0, terrain: 'coast' },
      { q: 2, r: 0, terrain: 'coast' },
      { q: 3, r: 0, terrain: 'grassland', regionKey: 'target' },
    ]);

    const result = findRegionCrossings(map, new Set(['origin']));

    expect(result.get('target')?.[0]).toEqual({
      targetRegionKey: 'target',
      embarkTile: { q: 0, r: 0 },
      disembarkTile: { q: 3, r: 0 },
      navalDistance: 2,
    });
  });

  it('returns an empty map when originRegionKeys is empty', () => {
    const map = testMap([{ q: 0, r: 0, terrain: 'grassland', regionKey: 'origin' }]);
    expect(findRegionCrossings(map, new Set())).toEqual(new Map());
  });

  it('never records a crossing back into one of the origin regions', () => {
    // Two tiles of the SAME region separated only by coast -- there is no
    // "other" region here, so no crossing should ever be recorded.
    const map = testMap([
      { q: 0, r: 0, terrain: 'grassland', regionKey: 'origin' },
      { q: 1, r: 0, terrain: 'coast' },
      { q: 2, r: 0, terrain: 'grassland', regionKey: 'origin' },
    ]);

    expect(findRegionCrossings(map, new Set(['origin']))).toEqual(new Map());
  });

  it('does not find a region beyond one hop', () => {
    // origin -- one coast tile -- nothing else exists, so 'target' (which
    // would need a second hop) is simply absent from the known map.
    const map = testMap([
      { q: 0, r: 0, terrain: 'grassland', regionKey: 'origin' },
      { q: 1, r: 0, terrain: 'coast' },
    ]);

    expect(findRegionCrossings(map, new Set(['origin'])).has('target')).toBe(false);
  });

  it('retains alternative landfalls in shortest sea leg order', () => {
    // A short crossing directly east (distance 1) and a longer one via the
    // south-east corridor (distance 3) into the SAME target region -- the
    // shortest appears first and the longer landfall remains available.
    const map = testMap([
      { q: 0, r: 0, terrain: 'grassland', regionKey: 'origin' },
      { q: 1, r: 0, terrain: 'coast' },
      { q: 2, r: 0, terrain: 'grassland', regionKey: 'target' },
      { q: 0, r: 1, terrain: 'coast' },
      { q: -1, r: 2, terrain: 'coast' },
      { q: -2, r: 3, terrain: 'coast' },
      { q: -3, r: 4, terrain: 'grassland', regionKey: 'target' },
    ]);

    const result = findRegionCrossings(map, new Set(['origin']));
    expect(result.get('target')?.[0]?.navalDistance).toBe(1);
    expect(result.get('target')?.map(crossing => crossing.disembarkTile)).toEqual([{ q: 2, r: 0 }, { q: -3, r: 4 }]);
  });

  it('keeps a longer sail when it avoids a slower march to another departure', () => {
    const start = { q: 0, r: 0 };
    const landing = { q: 9, r: 0 };
    const map = testMap([
      ...Array.from({ length: 8 }, (_, q) => ({ q, r: 0, terrain: 'grassland' as const, regionKey: 'origin' })),
      ...Array.from({ length: 9 }, (_, q) => ({ q, r: 1, terrain: 'coast' as const })),
      { q: 8, r: 0, terrain: 'coast' },
      { ...landing, terrain: 'grassland', regionKey: 'target' },
    ]);
    const origins = new Set(['origin']);
    const seaOnly = findRegionCrossings(map, origins).get('target')?.[0];
    expect(seaOnly).toMatchObject({ embarkTile: { q: 7, r: 0 }, disembarkTile: landing, navalDistance: 1 });

    const completeTrip = findRegionCrossings(map, origins, {
      start, landMovementPoints: 2, navalMovementPoints: 3,
    }).get('target')?.[0];

    expect(completeTrip).toMatchObject({ embarkTile: start, disembarkTile: landing, navalDistance: 9 });
  });

  it('ignores a tile with no regionKey as neither an origin nor a valid target', () => {
    // A ocean/coast expanse with an untagged land tile (regionKey undefined,
    // e.g. a pre-#1004 save not yet normalized) must not be recorded as a
    // reachable "target region" -- there is no key to record it under.
    const map = testMap([
      { q: 0, r: 0, terrain: 'grassland', regionKey: 'origin' },
      { q: 1, r: 0, terrain: 'coast' },
      { q: 2, r: 0, terrain: 'grassland' }, // no regionKey
    ]);

    expect(findRegionCrossings(map, new Set(['origin']))).toEqual(new Map());
  });

  it('is deterministic regardless of object key insertion order', () => {
    const tilesA = [
      { q: 0, r: 0, terrain: 'grassland' as TerrainType, regionKey: 'origin' },
      { q: 1, r: 0, terrain: 'coast' as TerrainType },
      { q: 2, r: 0, terrain: 'grassland' as TerrainType, regionKey: 'target' },
    ];
    const tilesB = [...tilesA].reverse();

    const resultA = findRegionCrossings(testMap(tilesA), new Set(['origin']));
    const resultB = findRegionCrossings(testMap(tilesB), new Set(['origin']));

    expect(resultA).toEqual(resultB);
  });
});

describe('findNearestDockingShore', () => {
  // home (1..4, 0): the passenger stands at (2,0). The nearer shore (1,0) lies beside a pocket of known water (0,0)
  // that reaches nothing; the farther shore (4,0) lies beside water that reaches the target's land at (7,0).
  const map = testMap([
    { q: 0, r: 0, terrain: 'coast' },
    { q: 1, r: 0, terrain: 'grassland', regionKey: 'home' },
    { q: 2, r: 0, terrain: 'grassland', regionKey: 'home' },
    { q: 3, r: 0, terrain: 'grassland', regionKey: 'home' },
    { q: 4, r: 0, terrain: 'grassland', regionKey: 'home' },
    { q: 5, r: 0, terrain: 'coast' },
    { q: 6, r: 0, terrain: 'coast' },
    { q: 7, r: 0, terrain: 'grassland', regionKey: 'target' },
  ]);
  const passenger = { id: 'settler', type: 'settler', owner: 'ai-1', position: { q: 2, r: 0 } } as Unit;
  const options = { completedTechs: [], maxSteps: 6, canEnter: () => true, canWaitOn: () => true };

  it('waits only beside water that reaches the target over water the civ knows (#1934)', () => {
    // lh-standard-medium: the settler's nearest shore faced water its civ had never seen joined to the target, so the
    // transport could not reach it and sailed to the target alone; the two waited apart for the rest of the plan.
    expect(findNearestDockingShore(map, passenger, { q: 7, r: 0 }, options)).toEqual({ q: 4, r: 0 });
  });

  it('finds no shore when no known water reaches the target', () => {
    const cut = { ...map, tiles: { ...map.tiles } };
    delete cut.tiles['6,0'];
    expect(findNearestDockingShore(cut, passenger, { q: 7, r: 0 }, options)).toBeNull();
  });

  it('waits only beside water the plan\'s own ship can sail to (#1934)', () => {
    // The same lh-standard-medium settler: its shore's water did reach the target, but only across open ocean, and
    // its plan's early transport sails coast only. Row (1..4, 0) is home; ocean runs along r = -1 and at (0,0);
    // coast (5,0) and (6,0) join only (4,0) to the ship at (6,0).
    const ocean = [{ q: 0, r: 0 }, ...[1, 2, 3, 4, 5].map(q => ({ q, r: -1 }))]
      .map(coord => ({ ...coord, terrain: 'ocean' as const }));
    const coastal = testMap([
      ...ocean,
      ...[1, 2, 3, 4].map(q => ({ q, r: 0, terrain: 'grassland' as const, regionKey: 'home' })),
      { q: 5, r: 0, terrain: 'coast' },
      { q: 6, r: 0, terrain: 'coast' },
      { q: 7, r: 0, terrain: 'grassland', regionKey: 'target' },
    ]);
    const ship = { id: 'ship', type: 'transport', owner: 'ai-1', position: { q: 6, r: 0 } } as Unit;
    const target = { q: 7, r: 0 };
    expect(findNearestDockingShore(coastal, passenger, target, options)).toEqual({ q: 2, r: 0 });
    const reachingWater = waterNavigableBy(coastal, [ship], []);
    expect([...reachingWater].sort()).toEqual(['5,0', '6,0']);
    expect(findNearestDockingShore(coastal, passenger, target, { ...options, reachingWater })).toEqual({ q: 4, r: 0 });
  });
});

