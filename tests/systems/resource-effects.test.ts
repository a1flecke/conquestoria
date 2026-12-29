import type { WorkingState } from '@/core/working-state';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { RESOURCE_DEFINITIONS } from '@/domain/resources/resource-definitions.catalog';
import { getCivHappinessFromResources } from '@/domain/resources/resource-access.queries';
import { calculateCityYields, getCityWorkedResourceEffects } from '@/domain/cities/city-yields.queries';
import type { GameState, ResourceYield } from '@/core/types';
import { completeCivs } from '../helpers/complete-civs';

// ── Shared helpers ────────────────────────────────────────────────────────────

function sumWorkedEffects(state: GameState, completed: readonly string[] = []): ResourceYield {
  const city = state.cities['city-1'];
  const bonus: ResourceYield = { food: 0, production: 0, gold: 0, science: 0 };
  if (!city) return bonus;
  for (const worked of getCityWorkedResourceEffects(city, state.map, completed)) {
    bonus[worked.effect.type as 'food' | 'production' | 'gold' | 'science'] += worked.effect.amount;
  }
  return bonus;
}

function makeTechState(completed: string[] = []) {
  return {
    completed,
    currentResearch: null,
    researchQueue: [],
    researchProgress: 0,
    trackPriorities: {} as never,
  };
}

/**
 * Builds a minimal GameState where 'player' owns a single city at (3,3) and
 * one additional resource tile at (4,3) (unless tileIsCity=true).
 */
function makeState(overrides: {
  tileResource?: string | null;
  tileImprovement?: string;
  tileImprovementTurnsLeft?: number;
  tileTerrain?: string;
  tileIsCity?: boolean;
  completed?: string[];
}): WorkingState {
  const {
    tileResource = null,
    tileImprovement = 'none',
    tileImprovementTurnsLeft = 0,
    tileTerrain = 'grassland',
    tileIsCity = false,
    completed = [],
  } = overrides;

  const cityPos = { q: 3, r: 3 };
  const tileCoord = tileIsCity ? cityPos : { q: 4, r: 3 };

  const tiles: Record<string, unknown> = {
    '3,3': {
      coord: cityPos, terrain: 'grassland', elevation: 'lowland',
      resource: tileIsCity ? tileResource : null,
      improvement: tileIsCity ? tileImprovement : 'none',
      improvementTurnsLeft: tileIsCity ? tileImprovementTurnsLeft : 0,
      hasRiver: false, wonder: null, owner: null,
    },
  };

  if (!tileIsCity) {
    tiles['4,3'] = {
      coord: tileCoord, terrain: tileTerrain, elevation: 'lowland',
      resource: tileResource, improvement: tileImprovement,
      improvementTurnsLeft: tileImprovementTurnsLeft,
      hasRiver: false, wonder: null, owner: null,
    };
  }

  const ownedTiles = tileIsCity ? [cityPos] : [cityPos, tileCoord];

  return completeCivs({
    map: { width: 10, height: 10, tiles, wrapsHorizontally: false, rivers: [] },
    cities: {
      'city-1': {
        id: 'city-1', name: 'TestCity', owner: 'player',
        position: cityPos, ownedTiles,
        population: 1, food: 0, production: 0, gold: 0,
        buildings: [], productionQueue: [], workedTiles: ownedTiles,
        specialistSlots: [], garrisonUnitId: null, hp: 100, maxHp: 100,
      } as unknown as never,
    },
    civilizations: {
      'player': {
        id: 'player',
        cities: ['city-1'],
        techState: makeTechState(completed),
      } as unknown as never,
    },
  } as unknown as WorkingState);
}

/** State with two off-center tiles having different resources */
function makeMultiResourceState(resources: Array<{
  resource: string;
  improvement: string;
  tech: string;
  terrain: string;
}>): GameState {
  const cityPos = { q: 3, r: 3 };
  const tiles: Record<string, unknown> = {
    '3,3': {
      coord: cityPos, terrain: 'grassland', elevation: 'lowland',
      resource: null, improvement: 'none', improvementTurnsLeft: 0,
      hasRiver: false, wonder: null, owner: null,
    },
  };
  const ownedTiles = [cityPos];
  const completed: string[] = [];

  resources.forEach((r, i) => {
    const coord = { q: 4 + i, r: 3 };
    tiles[`${coord.q},${coord.r}`] = {
      coord, terrain: r.terrain, elevation: 'lowland',
      resource: r.resource, improvement: r.improvement,
      improvementTurnsLeft: 0, hasRiver: false, wonder: null, owner: null,
    };
    ownedTiles.push(coord);
    if (!completed.includes(r.tech)) completed.push(r.tech);
  });

  return completeCivs({
    map: { width: 10, height: 10, tiles, wrapsHorizontally: false, rivers: [] },
    cities: {
      'city-1': {
        id: 'city-1', name: 'TestCity', owner: 'player',
        position: cityPos, ownedTiles,
        population: ownedTiles.length, food: 0, production: 0, gold: 0,
        buildings: [], productionQueue: [], workedTiles: ownedTiles,
        specialistSlots: [], garrisonUnitId: null, hp: 100, maxHp: 100,
      } as unknown as never,
    },
    civilizations: {
      'player': {
        id: 'player',
        cities: ['city-1'],
        techState: makeTechState(completed),
      } as unknown as never,
    },
  } as unknown as GameState);
}

// ── Catalog test ─────────────────────────────────────────────────────────────

describe('RESOURCE_DEFINITIONS catalog', () => {
  it('test 1: every entry has effect defined (not undefined — may be null)', () => {
    for (const def of RESOURCE_DEFINITIONS) {
      expect(def.effect, `${def.id} is missing effect field`).not.toBeUndefined();
    }
  });

  it('adds science from improved Uranium and Rare Earth deposits', () => {
    const state = makeMultiResourceState([
      { resource: 'uranium', improvement: 'mine', tech: 'nuclear-physics', terrain: 'hills' },
      { resource: 'rare-earth-elements', improvement: 'mine', tech: 'nanomaterials', terrain: 'desert' },
    ]);

    expect(sumWorkedEffects(state, fixtureValue(state.civilizations.player).techState.completed).science).toBe(2);
  });
});

// ── getCivHappinessFromResources ──────────────────────────────────────────────

describe('getCivHappinessFromResources', () => {
  it('test 2: returns 1 for a civ owning silk (plantation complete, irrigation known)', () => {
    const state = makeState({
      tileResource: 'silk', tileImprovement: 'plantation',
      tileImprovementTurnsLeft: 0, completed: ['irrigation'],
    });
    expect(getCivHappinessFromResources(state, 'player')).toBe(1);
  });

  it('test 7: three silk tiles → returns 1 (same-resource non-stacking)', () => {
    const cityPos = { q: 3, r: 3 };
    const silkTile = (q: number) => ({
      coord: { q, r: 3 }, terrain: 'grassland', elevation: 'lowland',
      resource: 'silk', improvement: 'plantation', improvementTurnsLeft: 0,
      hasRiver: false, wonder: null, owner: null,
    });
    const state: GameState = completeCivs({
      map: {
        width: 10, height: 10, wrapsHorizontally: false, rivers: [],
        tiles: {
          '3,3': { coord: cityPos, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null, owner: null },
          '4,3': silkTile(4),
          '5,3': silkTile(5),
          '6,3': silkTile(6),
        },
      } as unknown as never,
      cities: {
        'city-1': {
          id: 'city-1', name: 'TestCity', owner: 'player',
          position: cityPos,
          ownedTiles: [cityPos, { q: 4, r: 3 }, { q: 5, r: 3 }, { q: 6, r: 3 }],
          population: 1, food: 0, production: 0, gold: 0,
          buildings: [], productionQueue: [], workedTiles: [],
          specialistSlots: [], garrisonUnitId: null, hp: 100, maxHp: 100,
        } as unknown as never,
      },
      civilizations: {
        'player': {
          id: 'player', cities: ['city-1'],
          techState: makeTechState(['irrigation']),
        } as unknown as never,
      },
    } as unknown as GameState);

    expect(getCivHappinessFromResources(state, 'player')).toBe(1);
  });

  it('test 8: silk AND wine → returns 2 (different resources accumulate)', () => {
    const state = makeMultiResourceState([
      { resource: 'silk',  improvement: 'plantation', tech: 'irrigation', terrain: 'grassland' },
      { resource: 'wine',  improvement: 'plantation', tech: 'pottery',    terrain: 'plains'    },
    ]);
    expect(getCivHappinessFromResources(state, 'player')).toBe(2);
  });

  it('test 10a: civ with no owned resources → returns 0', () => {
    const state = makeState({ tileResource: null });
    expect(getCivHappinessFromResources(state, 'player')).toBe(0);
  });

  it('test 11a: copper/iron/horses/stone (null effect) → returns 0', () => {
    for (const resourceId of ['copper', 'iron', 'horses', 'stone'] as const) {
      const def = RESOURCE_DEFINITIONS.find(d => d.id === resourceId)!;
      const terrain = Array.isArray(def.terrain) ? def.terrain[0] : def.terrain;
      const state = makeState({
        tileResource: resourceId,
        tileImprovement: def.requiredImprovement,
        tileImprovementTurnsLeft: 0,
        tileTerrain: terrain,
        completed: [def.tech],
      });
      expect(getCivHappinessFromResources(state, 'player'), `${resourceId} should give 0 happiness`).toBe(0);
    }
  });

  it('test 13: improvement destroyed (improvementTurnsLeft > 0) → returns 0', () => {
    const state = makeState({
      tileResource: 'silk', tileImprovement: 'plantation',
      tileImprovementTurnsLeft: 2, completed: ['irrigation'],
    });
    expect(getCivHappinessFromResources(state, 'player')).toBe(0);
  });
});

// ── getCivResourceYieldBonus ──────────────────────────────────────────────────

describe('getCivResourceYieldBonus', () => {
  it('test 3: gems → { gold: 1, food: 0, production: 0, science: 0 }', () => {
    const state = makeState({
      tileResource: 'gems', tileImprovement: 'mine',
      tileImprovementTurnsLeft: 0, tileTerrain: 'hills',
      completed: ['mining-tech'],
    });
    const bonus = sumWorkedEffects(state, fixtureValue(state.civilizations.player).techState.completed);
    expect(bonus.gold).toBe(1);
    expect(bonus.food).toBe(0);
    expect(bonus.production).toBe(0);
    expect(bonus.science).toBe(0);
  });

  it('test 4: sheep → { production: 1, food: 0, gold: 0 }', () => {
    const state = makeState({
      tileResource: 'sheep', tileImprovement: 'pasture',
      tileImprovementTurnsLeft: 0, tileTerrain: 'plains',
      completed: ['animal-husbandry'],
    });
    const bonus = sumWorkedEffects(state, fixtureValue(state.civilizations.player).techState.completed);
    expect(bonus.production).toBe(1);
    expect(bonus.food).toBe(0);
    expect(bonus.gold).toBe(0);
  });

  it('test 5: cattle → { food: 1, gold: 0, production: 0 }', () => {
    const state = makeState({
      tileResource: 'cattle', tileImprovement: 'pasture',
      tileImprovementTurnsLeft: 0, tileTerrain: 'plains',
      completed: ['domestication'],
    });
    const bonus = sumWorkedEffects(state, fixtureValue(state.civilizations.player).techState.completed);
    expect(bonus.food).toBe(1);
    expect(bonus.gold).toBe(0);
  });

  it('test 6: salt → { gold: 1 }', () => {
    const state = makeState({
      tileResource: 'salt', tileImprovement: 'mine',
      tileImprovementTurnsLeft: 0, tileTerrain: 'hills',
      completed: ['pottery'],
    });
    const bonus = sumWorkedEffects(state, fixtureValue(state.civilizations.player).techState.completed);
    expect(bonus.gold).toBe(1);
  });

  it('test 9: gems AND silver → { gold: 2 } (different resources accumulate)', () => {
    const state = makeMultiResourceState([
      { resource: 'gems',   improvement: 'mine', tech: 'mining-tech', terrain: 'hills' },
      { resource: 'silver', improvement: 'mine', tech: 'mining-tech', terrain: 'hills' },
    ]);
    const bonus = sumWorkedEffects(state, fixtureValue(state.civilizations.player).techState.completed);
    expect(bonus.gold).toBe(2);
  });

  it('test 10b: civ with no resources → all zeros', () => {
    const state = makeState({ tileResource: null });
    const bonus = sumWorkedEffects(state, fixtureValue(state.civilizations.player).techState.completed);
    expect(bonus.food).toBe(0);
    expect(bonus.production).toBe(0);
    expect(bonus.gold).toBe(0);
    expect(bonus.science).toBe(0);
  });

  it('test 11b: copper/iron/horses/stone (null effect) → all zeros', () => {
    for (const resourceId of ['copper', 'iron', 'horses', 'stone'] as const) {
      const def = RESOURCE_DEFINITIONS.find(d => d.id === resourceId)!;
      const terrain = Array.isArray(def.terrain) ? def.terrain[0] : def.terrain;
      const state = makeState({
        tileResource: resourceId,
        tileImprovement: def.requiredImprovement,
        tileImprovementTurnsLeft: 0,
        tileTerrain: terrain,
        completed: [def.tech],
      });
      const bonus = sumWorkedEffects(state, fixtureValue(state.civilizations.player).techState.completed);
      expect(bonus.gold, `${resourceId} should give 0 gold`).toBe(0);
      expect(bonus.production, `${resourceId} should give 0 production`).toBe(0);
      expect(bonus.food, `${resourceId} should give 0 food`).toBe(0);
    }
  });

  it('test 12: happiness resources excluded from yield bonus (silk gives 0 gold/prod/food)', () => {
    const state = makeState({
      tileResource: 'silk', tileImprovement: 'plantation',
      tileImprovementTurnsLeft: 0, completed: ['irrigation'],
    });
    const bonus = sumWorkedEffects(state, fixtureValue(state.civilizations.player).techState.completed);
    expect(bonus.gold).toBe(0);
    expect(bonus.production).toBe(0);
    expect(bonus.food).toBe(0);
    expect(bonus.science).toBe(0);
  });

  it('a native tile benefits only the city that works it', () => {
    const state = makeState({
      tileResource: 'coal', tileImprovement: 'mine',
      tileImprovementTurnsLeft: 0, tileTerrain: 'hills',
      completed: ['steam-power'],
    });
    const working = state.cities['city-1'];
    const other = {
      ...fixtureValue(working),
      id: 'city-2',
      position: { q: 7, r: 3 },
      ownedTiles: [{ q: 7, r: 3 }],
      workedTiles: [{ q: 7, r: 3 }],
    };
    state.cities['city-2'] = other;

    expect(sumWorkedEffects(state, ['steam-power']).production).toBe(1);
    expect(getCityWorkedResourceEffects(other, state.map, ['steam-power'])).toEqual([]);
    expect(calculateCityYields(other, state.map, undefined, ['steam-power']).production)
      .toBeLessThan(calculateCityYields(fixtureValue(working), state.map, undefined, ['steam-power']).production);
  });

  it('an unworked resource or imported stock grants no native tile output', () => {
    const state = makeState({
      tileResource: 'iron', tileImprovement: 'mine',
      tileImprovementTurnsLeft: 0, tileTerrain: 'hills',
      completed: ['bronze-working'],
    });
    owned(state.cities, 'city-1').workedTiles = [fixtureValue(state.cities['city-1']).position];
    state.materialReservesByCiv = {
      player: {
        balances: { 'resource:iron': { native: 0, imported: 10 } },
        reservations: [],
        incoming: [],
      },
    };
    expect(getCityWorkedResourceEffects(fixtureValue(state.cities['city-1']), state.map, ['bronze-working'])).toEqual([]);
  });
});

// ── Save compatibility ────────────────────────────────────────────────────────

describe('save compatibility', () => {
  it('test 30: effect is static data on RESOURCE_DEFINITIONS, not stored in GameState', () => {
    const state = makeState({ tileResource: null });
    expect(getCivHappinessFromResources(state, 'player')).toBe(0);
    expect(sumWorkedEffects(state, fixtureValue(state.civilizations.player).techState.completed))
      .toEqual({ food: 0, production: 0, gold: 0, science: 0 });
  });
});
