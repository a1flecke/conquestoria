import { draftOf, type Draft } from '@/kernel/immutability';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import {
  applyMassSurveillanceReveal,
  applyReconReveals,
  applySatelliteSurveillance,
  applySharedVision,
  revealMinorCivCities,
} from '@/domain/visibility/vision-grants.commands';
import { createVisibilityMap, updateVisibility } from '@/domain/visibility/sight.commands';
import { getVisibility, isFog, isUnexplored, isVisible } from '@/domain/visibility/visibility-map.queries';
import { getTerrainVisionBonus } from '@/domain/visibility/sight.queries';
import { isForestConcealedUnit } from '@/domain/visibility/concealment.queries';
import type { GameMap, Unit, GameState, HexCoord } from '@/core/types';
import type { VisibilityMap } from '@/domain/visibility/visibility.types';
import { generateMap } from '@/engine/worldgen/map-generator';
import { hexKey } from '@/kernel/hex-utils';

function createWrappedGrasslandMap(width: number, height: number): Draft<GameMap> {
  const tiles: Draft<GameMap['tiles']> = {};
  for (let q = 0; q < width; q++) {
    for (let r = 0; r < height; r++) {
      tiles[hexKey({ q, r })] = {
        coord: { q, r },
        terrain: 'grassland',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        owner: null,
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
      };
    }
  }

  return {
    width,
    height,
    wrapsHorizontally: true,
    tiles,
    rivers: [],
  };
}

function makeWarrior(position: HexCoord): Draft<Unit> {
  return {
    id: 'edge-warrior',
    type: 'warrior',
    owner: 'player',
    position,
    movementPointsLeft: 2,
    health: 100,
    experience: 0,
    hasMoved: false,
    hasActed: false,
    isResting: false,
  };
}

describe('fog-of-war', () => {
  let map: GameMap;
  let vis: VisibilityMap;

  beforeEach(() => {
    map = generateMap(30, 30, 'fog-test');
    vis = createVisibilityMap();
  });

  it('starts fully unexplored', () => {
    expect(isUnexplored(vis, { q: 10, r: 10 })).toBe(true);
    expect(isVisible(vis, { q: 10, r: 10 })).toBe(false);
  });

  it('reveals tiles around a unit', () => {
    const unit: Draft<Unit> = {
      id: 'u1', type: 'scout', owner: 'p1',
      position: { q: 15, r: 15 }, movementPointsLeft: 3,
      health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };

    const { visibility: nextVis, newlyRevealed: revealed } = updateVisibility(vis, [unit], map);
    expect(isVisible(nextVis, { q: 15, r: 15 })).toBe(true);
    expect(revealed.length).toBeGreaterThan(0);
  });

  it('does not grant passive map vision to an aircraft assigned to an air base', () => {
    const basedAircraft: Draft<Unit> = {
      id: 'based-aircraft', type: 'biplane', owner: 'p1',
      position: { q: 15, r: 15 }, movementPointsLeft: 4,
      health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      airBase: { kind: 'city', cityId: 'airfield' },
    };

    const { visibility: nextVis } = updateVisibility(vis, [basedAircraft], map);

    expect(isVisible(nextVis, basedAircraft.position)).toBe(false);
  });

  it('scout has larger vision than warrior', () => {
    const scout: Draft<Unit> = {
      id: 'u1', type: 'scout', owner: 'p1',
      position: { q: 15, r: 15 }, movementPointsLeft: 3,
      health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    const warrior: Draft<Unit> = {
      id: 'u2', type: 'warrior', owner: 'p1',
      position: { q: 15, r: 15 }, movementPointsLeft: 2,
      health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };

    const visScout = createVisibilityMap();
    const visWarrior = createVisibilityMap();

    const scoutRevealed = updateVisibility(visScout, [scout], map).newlyRevealed;
    const warriorRevealed = updateVisibility(visWarrior, [warrior], map).newlyRevealed;

    expect(scoutRevealed.length).toBeGreaterThan(warriorRevealed.length);
  });

  it('previously visible tiles become fog when unit moves away', () => {
    const unit: Draft<Unit> = {
      id: 'u1', type: 'scout', owner: 'p1',
      position: { q: 15, r: 15 }, movementPointsLeft: 3,
      health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };

    const first = updateVisibility(vis, [unit], map);
    expect(isVisible(first.visibility, { q: 15, r: 15 })).toBe(true);

    // Move unit far away
    unit.position = { q: 1, r: 1 };
    const second = updateVisibility(first.visibility, [unit], map);

    // Old position should be fog (seen before but no longer visible)
    expect(isFog(second.visibility, { q: 15, r: 15 })).toBe(true);
    expect(isVisible(second.visibility, { q: 15, r: 15 })).toBe(false);
  });
});

describe('#1199 visibility purity', () => {
  it('updateVisibility returns a new VisibilityMap and does not mutate its input', () => {
    const map = generateMap(30, 30, 'fog-purity');
    const vis = draftOf(createVisibilityMap());
    vis.tiles['0,0'] = 'visible';
    const unit: Draft<Unit> = {
      id: 'u1', type: 'scout', owner: 'p1',
      position: { q: 15, r: 15 }, movementPointsLeft: 3,
      health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    const frozen = structuredClone(vis);

    const { visibility, newlyRevealed } = updateVisibility(vis, [unit], map);

    expect(vis).toEqual(frozen); // input untouched
    expect(visibility).not.toBe(vis); // new object
    expect(visibility.tiles['0,0']).toBe('fog');
    expect(newlyRevealed.length).toBeGreaterThan(0);
  });

  it('applyReconReveals returns a new GameState and does not mutate its input', () => {
    const state = {
      turn: 8,
      map: createWrappedGrasslandMap(8, 6),
      civilizations: {
        player: { visibility: createVisibilityMap() },
      },
      reconReveals: [{ ownerCivId: 'player', center: { q: 0, r: 2 }, range: 2, expiresAtTurn: 8 }],
    } as unknown as GameState;
    const before = structuredClone(state);

    const next = applyReconReveals(state, 'player');

    expect(state).toEqual(before);
    expect(next).not.toBe(state);
    expect(getVisibility(next.civilizations.player!.visibility, { q: 7, r: 2 })).toBe('visible');
  });
});

describe('temporary recon visibility', () => {
  it('overlays only the recon owner during the issuing turn without changing last seen', () => {
    const state = {
      turn: 8,
      map: createWrappedGrasslandMap(8, 6),
      civilizations: {
        player: { visibility: createVisibilityMap() },
        opponent: { visibility: createVisibilityMap() },
      },
      reconReveals: [{ ownerCivId: 'player', center: { q: 0, r: 2 }, range: 2, expiresAtTurn: 8 }],
    } as unknown as GameState;

    let next = applyReconReveals(state, 'player');
    next = applyReconReveals(next, 'opponent');

    expect(getVisibility(next.civilizations.player!.visibility, { q: 7, r: 2 })).toBe('visible');
    expect(getVisibility(next.civilizations.opponent!.visibility, { q: 7, r: 2 })).toBe('unexplored');
    expect(next.civilizations.player!.visibility.lastSeen).toEqual({});
  });
});

describe('wrapped fog-of-war', () => {
  it('reveals canonical wrapped tiles around a unit on the west map edge', () => {
    const map = createWrappedGrasslandMap(5, 4);
    const vis = draftOf(createVisibilityMap());
    const unit = makeWarrior({ q: 0, r: 1 });

    const { visibility: revealedVis, newlyRevealed: revealed } = updateVisibility(vis, [unit], map);

    expect(getVisibility(revealedVis, { q: 4, r: 1 })).toBe('visible');
    expect(getVisibility(revealedVis, { q: 4, r: 2 })).toBe('visible');
    expect(revealed.map(hexKey)).toContain('4,1');
    expect(Object.keys(revealedVis.tiles).some(key => key.startsWith('-'))).toBe(false);
  });

  it('reveals canonical wrapped tiles around a unit on the east map edge', () => {
    const map = createWrappedGrasslandMap(5, 4);
    const vis = draftOf(createVisibilityMap());
    const unit = makeWarrior({ q: 4, r: 1 });

    const { visibility: nextVis } = updateVisibility(vis, [unit], map);

    expect(getVisibility(nextVis, { q: 0, r: 1 })).toBe('visible');
    expect(getVisibility(nextVis, { q: 0, r: 0 })).toBe('visible');
    expect(Object.keys(nextVis.tiles).some(key => Number(key.split(',')[0]) >= map.width)).toBe(false);
  });

  it('uses wrapped range for city vision', () => {
    const map = createWrappedGrasslandMap(5, 4);
    const vis = draftOf(createVisibilityMap());

    const { visibility: nextVis } = updateVisibility(vis, [], map, [{ q: 0, r: 1 }]);

    expect(getVisibility(nextVis, { q: 4, r: 1 })).toBe('visible');
    expect(getVisibility(nextVis, { q: 4, r: 2 })).toBe('visible');
  });

  it('uses wrapped range for shared vision', () => {
    const map = createWrappedGrasslandMap(5, 4);
    const vis = draftOf(createVisibilityMap());

    const shown = applySharedVision(vis, [{ q: 0, r: 1 }], map);

    expect(getVisibility(shown, { q: 4, r: 1 })).toBe('visible');
    expect(getVisibility(shown, { q: 4, r: 2 })).toBe('visible');
  });

  it('treats explored wrapped neighbors as nearby when revealing minor-civ cities', () => {
    const map = createWrappedGrasslandMap(5, 4);
    const vis = draftOf(createVisibilityMap());
    vis.tiles['4,1'] = 'fog';

    const shown = revealMinorCivCities(vis, [{ q: 0, r: 1 }], map);

    expect(getVisibility(shown, { q: 0, r: 1 })).toBe('visible');
  });

  it('matches movement wrapping: a wrapped reachable tile is also visible', async () => {
    const { getMovementRange } = await import('@/domain/units/movement-range.queries');
    const map = createWrappedGrasslandMap(5, 4);
    const vis = draftOf(createVisibilityMap());
    const unit = makeWarrior({ q: 0, r: 1 });
    const wrappedNeighbor = { q: 4, r: 1 };

    const movementRange = getMovementRange(unit, map, {}, {});
    const { visibility: nextVis } = updateVisibility(vis, [unit], map);

    expect(movementRange.map(hexKey)).toContain(hexKey(wrappedNeighbor));
    expect(getVisibility(nextVis, wrappedNeighbor)).toBe('visible');
  });

  it('does not reveal tiles around embarked cargo or dead units', () => {
    const map = createWrappedGrasslandMap(5, 4);
    const vis = draftOf(createVisibilityMap());
    const embarked = { ...makeWarrior({ q: 2, r: 2 }), transportId: 'ship-1' };
    const dead = { ...makeWarrior({ q: 0, r: 0 }), health: 0 };

    const { visibility: nextVis } = updateVisibility(vis, [embarked, dead], map);

    expect(getVisibility(nextVis, { q: 2, r: 2 })).toBe('unexplored');
    expect(getVisibility(nextVis, { q: 0, r: 0 })).toBe('unexplored');
  });
});

describe('new terrain vision', () => {
  it('jungle has -1 vision penalty', () => {
    expect(getTerrainVisionBonus('jungle')).toBe(-1);
  });

  it('swamp has no vision bonus', () => {
    expect(getTerrainVisionBonus('swamp')).toBe(0);
  });
});

describe('minor civ visibility', () => {
  it('reveals minor civ city when nearby tile explored', () => {
    const vis = draftOf(createVisibilityMap());
    const mcCityPos = { q: 10, r: 10 };
    // Explore a tile within 2 hexes
    vis.tiles['11,10'] = 'fog';

    const shown = revealMinorCivCities(vis, [mcCityPos]);
    expect(shown.tiles[hexKey(mcCityPos)]).toBe('visible');
  });

  it('does not reveal distant minor civ city', () => {
    const vis = draftOf(createVisibilityMap());
    const mcCityPos = { q: 10, r: 10 };
    // Explore tile far away
    vis.tiles['20,20'] = 'fog';

    const shown = revealMinorCivCities(vis, [mcCityPos]);
    expect(shown.tiles[hexKey(mcCityPos)]).toBeUndefined();
  });

  // BFS water-block tests (issue #216)
  function makeMapWithWaterColumn(
    width: number,
    height: number,
    waterColumn: number,
  ): Draft<GameMap> {
    const tiles: Draft<GameMap['tiles']> = {};
    for (let q = 0; q < width; q++) {
      for (let r = 0; r < height; r++) {
        tiles[`${q},${r}`] = {
          coord: { q, r },
          terrain: q === waterColumn ? 'ocean' : 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          improvementTurnsLeft: 0,
          owner: null,
          hasRiver: false,
          wonder: null,
        };
      }
    }
    return draftOf({ tiles, width, height, wrapsHorizontally: false } as GameMap);
  }

  it('does not reveal city across a water column (BFS water block)', () => {
    // City at q=4, explored tile at q=6, ocean column at q=5
    // BFS cannot cross q=5, so q=6 fog tile must not trigger reveal
    const map = makeMapWithWaterColumn(10, 5, 5);
    const vis = draftOf(createVisibilityMap());
    vis.tiles['6,2'] = 'fog'; // explored tile 2 steps east of city, separated by ocean

    const shown = revealMinorCivCities(vis, [{ q: 4, r: 2 }], map);

    expect(shown.tiles['4,2']).toBeUndefined(); // must NOT be revealed
  });

  it('reveals city when explored tile is reachable by land path within radius', () => {
    // City at q=4, explored at q=3 (1 step, no water) — must reveal
    const map = makeMapWithWaterColumn(10, 5, 8); // water far away
    const vis = draftOf(createVisibilityMap());
    vis.tiles['3,2'] = 'fog';

    const shown = revealMinorCivCities(vis, [{ q: 4, r: 2 }], map);

    expect(shown.tiles['4,2']).toBe('visible');
  });

  it('does not reveal city when only explored tiles are across water on a wrapping map', () => {
    // Wrapping map: ocean at q=5, city at q=4, explored tile at q=6
    const map = makeMapWithWaterColumn(10, 5, 5);
    (map as any).wrapsHorizontally = true;
    const vis = draftOf(createVisibilityMap());
    vis.tiles['6,2'] = 'fog';

    const shown = revealMinorCivCities(vis, [{ q: 4, r: 2 }], map);

    expect(shown.tiles['4,2']).toBeUndefined();
  });

  it('adds shared vision for friendly minor civ', () => {
    const vis = draftOf(createVisibilityMap());
    const friendlyUnitPositions = [{ q: 15, r: 15 }];
    const map = { tiles: {}, width: 30, height: 30 } as any;
    for (let q = 13; q <= 17; q++) {
      for (let r = 13; r <= 17; r++) {
        map.tiles[`${q},${r}`] = { coord: { q, r }, terrain: 'grassland' };
      }
    }

    const shown = applySharedVision(vis, friendlyUnitPositions, map);
    expect(shown.tiles['15,15']).toBe('visible');
  });
});

describe('satellite surveillance', () => {
  function makeSatelliteVisionFixture(): GameState {
    return {
      turn: 20,
      era: 5,
      currentPlayer: 'player',
      gameOver: false,
      winner: null,
      map: {
        width: 12,
        height: 12,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '5,5': { coord: { q: 5, r: 5 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '5,6': { coord: { q: 5, r: 6 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        },
      },
      units: {},
      cities: {},
      civilizations: {
        player: {
          id: 'player',
          name: 'Player',
          color: '#4a90d9',
          isHuman: true,
          civType: 'generic',
          cities: [],
          units: [],
          techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0,
          visibility: createVisibilityMap(),
          score: 0,
          diplomacy: {} as any,
        },
        'ai-1': {
          id: 'ai-1',
          name: 'AI',
          color: '#c4a94d',
          isHuman: false,
          civType: 'generic',
          cities: [],
          units: [],
          techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0,
          visibility: createVisibilityMap(),
          score: 0,
          diplomacy: {} as any,
        },
      },
      barbarianCamps: {},
      minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
      tribalVillages: {},
      discoveredWonders: {},
      wonderDiscoverers: {},
      embargoes: [],
      defensiveLeagues: [],
      idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    } as GameState;
  }

  it('satellite surveillance grants territory vision without permanently mutating base visibility rules', () => {
    const state = makeSatelliteVisionFixture();
    const result = applySatelliteSurveillance(state, 'player', 'ai-1');
    expect(fixtureValue(result.civilizations.player).visibility.tiles['5,5']).toBe('visible');
    expect(fixtureValue(result.civilizations.player).visibility.tiles['5,6']).toBe('visible');

    const freshVisibility = createVisibilityMap();
    expect(freshVisibility.tiles['5,5']).toBeUndefined();
  });
});

describe('MR6: mass-surveillance reveal', () => {
  function makeMassSurveillanceFixture() {
    return {
      turn: 1,
      era: 12,
      currentPlayer: 'player',
      gameOver: false,
      winner: null,
      map: {
        width: 12,
        height: 12,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '5,5': { coord: { q: 5, r: 5 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '6,6': { coord: { q: 6, r: 6 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '7,7': { coord: { q: 7, r: 7 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        },
      },
      units: {
        'enemy-unit': { id: 'enemy-unit', type: 'warrior', owner: 'ai-enemy', position: { q: 5, r: 5 }, movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false },
        'neutral-unit': { id: 'neutral-unit', type: 'warrior', owner: 'ai-neutral', position: { q: 6, r: 6 }, movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false },
        'own-unit': { id: 'own-unit', type: 'warrior', owner: 'player', position: { q: 7, r: 7 }, movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false },
      },
      cities: {},
      civilizations: {
        player: {
          id: 'player',
          name: 'Player',
          color: '#4a90d9',
          isHuman: true,
          civType: 'generic',
          cities: [],
          units: ['own-unit'],
          techState: { completed: ['mass-surveillance'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0,
          visibility: createVisibilityMap(),
          score: 0,
          diplomacy: { atWarWith: ['ai-enemy'] } as any,
        },
        'ai-enemy': {
          id: 'ai-enemy',
          name: 'Enemy',
          color: '#c4a94d',
          isHuman: false,
          civType: 'generic',
          cities: [],
          units: ['enemy-unit'],
          techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0,
          visibility: createVisibilityMap(),
          score: 0,
          diplomacy: { atWarWith: [] } as any,
        },
        'ai-neutral': {
          id: 'ai-neutral',
          name: 'Neutral',
          color: '#88cc88',
          isHuman: false,
          civType: 'generic',
          cities: [],
          units: ['neutral-unit'],
          techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0,
          visibility: createVisibilityMap(),
          score: 0,
          diplomacy: { atWarWith: [] } as any,
        },
      },
      barbarianCamps: {},
      minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
      tribalVillages: {},
      discoveredWonders: {},
      wonderDiscoverers: {},
      embargoes: [],
      defensiveLeagues: [],
      idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    } as GameState;
  }

  it('reveals the tile of an at-war civ unit', () => {
    const state = makeMassSurveillanceFixture();
    const result = applyMassSurveillanceReveal(state, 'player');
    expect(fixtureValue(result.civilizations.player).visibility.tiles['5,5']).toBe('visible');
  });

  it('does not reveal a neutral (not-at-war) civ unit', () => {
    const state = makeMassSurveillanceFixture();
    const result = applyMassSurveillanceReveal(state, 'player');
    expect(fixtureValue(result.civilizations.player).visibility.tiles['6,6']).toBeUndefined();
  });

  it('does not reveal the viewer\'s own units', () => {
    const state = makeMassSurveillanceFixture();
    const result = applyMassSurveillanceReveal(state, 'player');
    expect(fixtureValue(result.civilizations.player).visibility.tiles['7,7']).toBeUndefined();
  });

  it('is per-viewer: revealing for the player does not affect another civ\'s visibility', () => {
    const state = makeMassSurveillanceFixture();
    const result = applyMassSurveillanceReveal(state, 'player');
    expect(fixtureValue(result.civilizations['ai-neutral']).visibility.tiles['5,5']).toBeUndefined();
  });
});

describe('forest concealment', () => {
  it('conceals Lothlorien units in forest unless the viewer has adjacent contact', () => {
    const state = {
      turn: 1,
      era: 1,
      currentPlayer: 'player',
      gameOver: false,
      winner: null,
      map: {
        width: 10,
        height: 10,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '4,4': { coord: { q: 4, r: 4 }, terrain: 'forest', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '2,2': { coord: { q: 2, r: 2 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '4,5': { coord: { q: 4, r: 5 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        },
      },
      units: {
        hidden: { id: 'hidden', type: 'warrior', owner: 'ai-1', position: { q: 4, r: 4 }, movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false },
        scout: { id: 'scout', type: 'scout', owner: 'player', position: { q: 2, r: 2 }, movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false },
      },
      cities: {},
      civilizations: {
        player: { id: 'player', civType: 'egypt', units: ['scout'], cities: [], visibility: createVisibilityMap(), techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any }, gold: 0, score: 0, isHuman: true, name: 'Player', color: '#4a90d9', diplomacy: {} as any },
        'ai-1': { id: 'ai-1', civType: 'lothlorien', units: ['hidden'], cities: [], visibility: createVisibilityMap(), techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any }, gold: 0, score: 0, isHuman: false, name: 'Lothlorien', color: '#4d7c0f', diplomacy: {} as any },
      },
      barbarianCamps: {},
      minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
      tribalVillages: {},
      discoveredWonders: {},
      wonderDiscoverers: {},
      embargoes: [],
      defensiveLeagues: [],
      idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    } as GameState;

    expect(isForestConcealedUnit(state, 'player', fixtureValue(state.units.hidden))).toBe(true);

    owned(state.units, 'scout').position = { q: 4, r: 5 };
    expect(isForestConcealedUnit(state, 'player', fixtureValue(state.units.hidden))).toBe(false);
  });

  it('treats wrapped-edge adjacent contact as enough to reveal concealed forest units', () => {
    const state = {
      turn: 1,
      era: 1,
      currentPlayer: 'player',
      gameOver: false,
      winner: null,
      map: createWrappedGrasslandMap(5, 4),
      units: {
        hidden: { id: 'hidden', type: 'warrior', owner: 'ai-1', position: { q: 4, r: 1 }, movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false },
        scout: { id: 'scout', type: 'scout', owner: 'player', position: { q: 0, r: 1 }, movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false },
      },
      cities: {},
      civilizations: {
        player: { id: 'player', civType: 'egypt', units: ['scout'], cities: [], visibility: createVisibilityMap(), techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any }, gold: 0, score: 0, isHuman: true, name: 'Player', color: '#4a90d9', diplomacy: {} as any },
        'ai-1': { id: 'ai-1', civType: 'lothlorien', units: ['hidden'], cities: [], visibility: createVisibilityMap(), techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any }, gold: 0, score: 0, isHuman: false, name: 'Lothlorien', color: '#4d7c0f', diplomacy: {} as any },
      },
      barbarianCamps: {},
      minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
      tribalVillages: {},
      discoveredWonders: {},
      wonderDiscoverers: {},
      embargoes: [],
      defensiveLeagues: [],
      idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    } as GameState;
    owned(state, 'map').tiles['4,1'] = { ...draftOf(fixtureValue(state.map.tiles['4,1'])), terrain: 'forest' };

    expect(isForestConcealedUnit(state, 'player', fixtureValue(state.units.hidden))).toBe(false);
  });

  it('treats wrapped-edge adjacent cities as enough to reveal concealed forest units', () => {
    const state = {
      turn: 1,
      era: 1,
      currentPlayer: 'player',
      gameOver: false,
      winner: null,
      map: createWrappedGrasslandMap(5, 4),
      units: {
        hidden: { id: 'hidden', type: 'warrior', owner: 'ai-1', position: { q: 4, r: 1 }, movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false },
      },
      cities: {
        'city-player': { id: 'city-player', name: 'Edge City', owner: 'player', position: { q: 0, r: 1 }, population: 1, food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost', grid: [], gridSize: 3, unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0 },
      },
      civilizations: {
        player: { id: 'player', civType: 'egypt', units: [], cities: ['city-player'], visibility: createVisibilityMap(), techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any }, gold: 0, score: 0, isHuman: true, name: 'Player', color: '#4a90d9', diplomacy: {} as any },
        'ai-1': { id: 'ai-1', civType: 'lothlorien', units: ['hidden'], cities: [], visibility: createVisibilityMap(), techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any }, gold: 0, score: 0, isHuman: false, name: 'Lothlorien', color: '#4d7c0f', diplomacy: {} as any },
      },
      barbarianCamps: {},
      minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
      tribalVillages: {},
      discoveredWonders: {},
      wonderDiscoverers: {},
      embargoes: [],
      defensiveLeagues: [],
      idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    } as GameState;
    owned(state, 'map').tiles['4,1'] = { ...draftOf(fixtureValue(state.map.tiles['4,1'])), terrain: 'forest' };

    expect(isForestConcealedUnit(state, 'player', fixtureValue(state.units.hidden))).toBe(false);
  });

  it('#1830: surveillance reveals avoid full-state structuredClone while keeping input state immutable', () => {
    const state = {
      turn: 10,
      era: 12,
      currentPlayer: 'player',
      gameOver: false,
      winner: null,
      map: {
        width: 10,
        height: 10,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '3,3': { coord: { q: 3, r: 3 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '4,4': { coord: { q: 4, r: 4 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        },
      },
      units: {
        enemy: { id: 'enemy', type: 'warrior', owner: 'ai-1', position: { q: 4, r: 4 }, movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false },
      },
      cities: {},
      civilizations: {
        player: { id: 'player', civType: 'egypt', units: [], cities: [], visibility: createVisibilityMap(), techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any }, gold: 0, score: 0, isHuman: true, name: 'Player', color: '#4a90d9', diplomacy: { atWarWith: ['ai-1'] } as any },
        'ai-1': { id: 'ai-1', civType: 'rome', units: ['enemy'], cities: [], visibility: createVisibilityMap(), techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any }, gold: 0, score: 0, isHuman: false, name: 'Rome', color: '#c44', diplomacy: { atWarWith: ['player'] } as any },
      },
      barbarianCamps: {},
      minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
      tribalVillages: {},
      discoveredWonders: {},
      wonderDiscoverers: {},
      embargoes: [],
      defensiveLeagues: [],
      idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    } as GameState;

    const originalClone = globalThis.structuredClone;
    let cloneCalls = 0;
    globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
      cloneCalls += 1;
      return originalClone(value, options);
    }) as typeof structuredClone;

    try {
      const sat = applySatelliteSurveillance(state, 'player', 'ai-1');
      const mass = applyMassSurveillanceReveal(state, 'player');
      expect(cloneCalls).toBe(0);
      expect(fixtureValue(sat.civilizations.player).visibility.tiles['3,3']).toBe('visible');
      expect(fixtureValue(mass.civilizations.player).visibility.tiles['4,4']).toBe('visible');
      expect(fixtureValue(state.civilizations.player).visibility.tiles['3,3']).toBeUndefined();
      expect(fixtureValue(state.civilizations.player).visibility.tiles['4,4']).toBeUndefined();
    } finally {
      globalThis.structuredClone = originalClone;
    }
  });

  it('skips units with non-finite health when computing visibility', () => {
    const map = createWrappedGrasslandMap(6, 6);
    const result = updateVisibility(
      createVisibilityMap(),
      [{ id: 'inf', type: 'scout', owner: 'player', position: { q: 2, r: 2 }, movementPointsLeft: 2, health: Number.POSITIVE_INFINITY, experience: 0, hasMoved: false, hasActed: false, isResting: false }],
      map,
      [],
    );
    expect(result.visibility.tiles['2,2']).toBeUndefined();
  });
});
