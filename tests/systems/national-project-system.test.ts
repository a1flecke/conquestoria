import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import type { GameState } from '@/core/types';
import {
  getNationalProjectMultiplier,
  getNationalProjectCivYieldBonus,
  getReservedNationalProjectKeys,
  expireNationalProjects,
  chooseCircularManufacturingMaterial,
  getCircularManufacturingMaterial,
  normalizeNationalProjects,
} from '@/systems/national-project-system';

function makeState(overrides: Partial<GameState> = {}): GameState {
  return {
    turn: 1,
    era: 5,
    currentPlayer: 'p1',
    civilizations: {},
    cities: {},
    units: {},
    map: { width: 1, height: 1, tiles: {}, wrapsHorizontally: false, rivers: [] },
    minorCivs: {},
    techDiscoveries: {},
    completedLegendaryWonders: {},
    legendaryWonderProjects: {},
    legendaryWonderHistory: { races: {}, completions: {} },
    diplomacyState: { relationships: {} },
    pirateState: null,
    tradeRoutes: {},
    espionage: {},
    embargoes: [],
    defensiveLeagues: [],
    p1: false,
    gameOver: false,
    winner: null,
    settings: {} as any,
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    idCounters: { nextUnitId: 0, nextCityId: 0, nextRouteId: 0 },
    ...overrides,
  } as GameState;
}

describe('getNationalProjectMultiplier', () => {
  it('returns 1 when delta === 0', () => expect(getNationalProjectMultiplier(5, 5)).toBe(1));
  it('returns 1 when delta === 1', () => expect(getNationalProjectMultiplier(6, 5)).toBe(1));
  it('returns 0.5 when delta === 2', () => expect(getNationalProjectMultiplier(7, 5)).toBe(0.5));
  it('returns 0 when delta === 3', () => expect(getNationalProjectMultiplier(8, 5)).toBe(0));
  it('returns 0 when delta > 3', () => expect(getNationalProjectMultiplier(10, 5)).toBe(0));
});

describe('getReservedNationalProjectKeys', () => {
  it('reserves both completed and currently queued empire-unique projects', () => {
    const state = makeState({
      civilizations: {
        p1: { id: 'p1', cities: ['c1', 'c2'] } as any,
        p2: { id: 'p2', cities: ['c3'] } as any,
      },
      cities: {
        c1: { id: 'c1', owner: 'p1', productionQueue: ['communal_stores'] } as any,
        c2: { id: 'c2', owner: 'p1', productionQueue: ['warrior'] } as any,
        c3: { id: 'c3', owner: 'p2', productionQueue: ['communal_stores'] } as any,
      },
      builtNationalProjects: {
        'p1:sacred_grove': { civId: 'p1', cityId: 'c2', eraBuilt: 1 },
        'p2:tribal_muster_ground': { civId: 'p2', cityId: 'c3', eraBuilt: 1 },
      },
    });

    expect([...getReservedNationalProjectKeys(state, 'p1')].sort()).toEqual([
      'p1:communal_stores',
      'p1:sacred_grove',
    ]);
  });
});

describe('normalizeNationalProjects', () => {
  it('#927 removes a captured Regional Capital record and its foreign-held building', () => {
    const state = makeState({
      civilizations: { p1: { id: 'p1', cities: ['capital'] } as any, p2: { id: 'p2', cities: ['seat'] } as any },
      cities: {
        capital: { id: 'capital', owner: 'p1', buildings: [], productionQueue: [] } as any,
        seat: { id: 'seat', owner: 'p2', buildings: ['regional_capital'], productionQueue: [] } as any,
      },
      builtNationalProjects: { 'p1:regional_capital': { civId: 'p1', cityId: 'seat', eraBuilt: 4 } },
    });

    const normalized = normalizeNationalProjects(state);
    expect(normalized.builtNationalProjects).toEqual({});
    expect(fixtureValue(normalized.cities.seat).buildings).not.toContain('regional_capital');
  });
});

describe('Circular Manufacturing Network material choice', () => {
  it('persists an explicitly selected soft-material substitution only after the project is built', () => {
    const state = makeState({
      builtNationalProjects: {
        'p1:circular_manufacturing_network': { civId: 'p1', cityId: 'city1', eraBuilt: 13 },
      },
    });

    const result = chooseCircularManufacturingMaterial(state, 'p1', 'battery-minerals');

    expect(result.nationalProjectChoices).toEqual({
      'p1:circular_manufacturing_network': 'battery-minerals',
    });
    expect(getCircularManufacturingMaterial(result, 'p1')).toBe('battery-minerals');
  });

  it('does not create an automatic or invalid material choice', () => {
    const state = makeState();

    expect(getCircularManufacturingMaterial(state, 'p1')).toBeUndefined();
    expect(() => chooseCircularManufacturingMaterial(state, 'p1', 'iron')).toThrow('not built');
  });
});

describe('getNationalProjectCivYieldBonus', () => {
  it('returns empty object when no builtNationalProjects', () => {
    expect(getNationalProjectCivYieldBonus(makeState(), 'p1')).toEqual({});
  });

  it('uses the owning civilization era instead of a higher World Age', () => {
    const state = makeState({
      era: 5,
      civilizations: {
        p1: { id: 'p1', isEliminated: false, techState: { completed: [] } },
      } as any,
      builtNationalProjects: {
        'p1:communal_stores': { civId: 'p1', cityId: 'city1', eraBuilt: 1 },
      },
    });

    expect(getNationalProjectCivYieldBonus(state, 'p1')).toEqual({ food: 2 });
  });

  // royal_academy is defined in Task 9 (NP definitions) — re-enable when BUILDINGS has it
  it.skip('sums civYieldBonus for active projects of this civ (royal_academy: science 4, era delta 0)', () => {
    const state = makeState({
      era: 5,
      builtNationalProjects: {
        'p1:royal_academy': { civId: 'p1', cityId: 'city1', eraBuilt: 5 },
      },
    });
    expect(getNationalProjectCivYieldBonus(state, 'p1').science).toBe(4);
  });

  it.skip('applies 0.5 multiplier for fading projects (era delta 2)', () => {
    const state = makeState({
      era: 7,
      builtNationalProjects: {
        'p1:royal_academy': { civId: 'p1', cityId: 'city1', eraBuilt: 5 },
      },
    });
    expect(getNationalProjectCivYieldBonus(state, 'p1').science).toBe(2); // 4 * 0.5
  });

  it('ignores expired projects (era delta >= 3)', () => {
    const state = makeState({
      era: 8,
      builtNationalProjects: {
        'p1:royal_academy': { civId: 'p1', cityId: 'city1', eraBuilt: 5 },
      },
    });
    expect(getNationalProjectCivYieldBonus(state, 'p1')).toEqual({});
  });

  it('does not count other civs projects', () => {
    const state = makeState({
      era: 5,
      builtNationalProjects: {
        'p2:royal_academy': { civId: 'p2', cityId: 'city2', eraBuilt: 5 },
      },
    });
    expect(getNationalProjectCivYieldBonus(state, 'p1')).toEqual({});
  });

  it('grand_bazaar: +1 gold per city (1 city = 1 gold)', () => {
    const state = makeState({
      era: 2,
      cities: {
        c1: {
          id: 'c1', owner: 'p1', name: 'A', position: { q: 0, r: 0 },
          population: 1, food: 0, foodNeeded: 10, buildings: [],
          productionQueue: [], productionProgress: 0,
          ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'village',
        } as any,
      },
      builtNationalProjects: {
        'p1:grand_bazaar': { civId: 'p1', cityId: 'c1', eraBuilt: 2 },
      },
    });
    expect(getNationalProjectCivYieldBonus(state, 'p1').gold).toBe(1);
  });

  it('grand_bazaar: scales to 3 cities', () => {
    const state = makeState({
      era: 2,
      cities: {
        c1: { id: 'c1', owner: 'p1', name: 'A', position: { q: 0, r: 0 }, population: 1, food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'village' } as any,
        c2: { id: 'c2', owner: 'p1', name: 'B', position: { q: 1, r: 0 }, population: 1, food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'village' } as any,
        c3: { id: 'c3', owner: 'p1', name: 'C', position: { q: 2, r: 0 }, population: 1, food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'village' } as any,
      },
      builtNationalProjects: {
        'p1:grand_bazaar': { civId: 'p1', cityId: 'c1', eraBuilt: 2 },
      },
    });
    expect(getNationalProjectCivYieldBonus(state, 'p1').gold).toBe(3);
  });

  const cityStub = (id: string) => ({
    id, owner: 'p1', name: id, position: { q: 0, r: 0 },
    population: 1, food: 0, foodNeeded: 10, buildings: [],
    productionQueue: [], productionProgress: 0,
    ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'village',
  } as any);

  it('colonial_administration: 0 gold with exactly 4 cities (at threshold)', () => {
    const state = makeState({
      era: 6,
      cities: { c1: cityStub('c1'), c2: cityStub('c2'), c3: cityStub('c3'), c4: cityStub('c4') },
      builtNationalProjects: {
        'p1:colonial_administration': { civId: 'p1', cityId: 'c1', eraBuilt: 6 },
      },
    });
    expect(getNationalProjectCivYieldBonus(state, 'p1').gold ?? 0).toBe(0);
  });

  it('colonial_administration: +2 gold with 5 cities (1 beyond threshold)', () => {
    const state = makeState({
      era: 6,
      cities: {
        c1: cityStub('c1'), c2: cityStub('c2'), c3: cityStub('c3'),
        c4: cityStub('c4'), c5: cityStub('c5'),
      },
      builtNationalProjects: {
        'p1:colonial_administration': { civId: 'p1', cityId: 'c1', eraBuilt: 6 },
      },
    });
    expect(getNationalProjectCivYieldBonus(state, 'p1').gold).toBe(2);
  });

  it('colonial_administration: +6 gold with 7 cities (3 beyond threshold)', () => {
    const state = makeState({
      era: 6,
      cities: {
        c1: cityStub('c1'), c2: cityStub('c2'), c3: cityStub('c3'),
        c4: cityStub('c4'), c5: cityStub('c5'), c6: cityStub('c6'), c7: cityStub('c7'),
      },
      builtNationalProjects: {
        'p1:colonial_administration': { civId: 'p1', cityId: 'c1', eraBuilt: 6 },
      },
    });
    expect(getNationalProjectCivYieldBonus(state, 'p1').gold).toBe(6);
  });

  it('colonial_administration: fades at era delta 2 (halves the per-city gold)', () => {
    const state = makeState({
      era: 8,
      cities: {
        c1: cityStub('c1'), c2: cityStub('c2'), c3: cityStub('c3'),
        c4: cityStub('c4'), c5: cityStub('c5'),
      },
      builtNationalProjects: {
        'p1:colonial_administration': { civId: 'p1', cityId: 'c1', eraBuilt: 6 },
      },
    });
    expect(getNationalProjectCivYieldBonus(state, 'p1').gold).toBe(1); // 2 * 0.5
  });
});

describe('expireNationalProjects', () => {
  it('returns unchanged state when nothing expires', () => {
    const state = makeState({
      era: 6,
      builtNationalProjects: { 'p1:royal_academy': { civId: 'p1', cityId: 'city1', eraBuilt: 5 } },
    });
    const { expired } = expireNationalProjects(state, 6);
    expect(expired).toHaveLength(0);
  });

  it('removes expired project from builtNationalProjects and city.buildings', () => {
    const state = makeState({
      era: 8,
      cities: {
        city1: {
          id: 'city1', name: 'Rome', owner: 'p1', position: { q: 0, r: 0 },
          population: 3, food: 0, foodNeeded: 10,
          buildings: ['library', 'royal_academy'],
          productionQueue: [], productionProgress: 0,
          ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'town',
        } as any,
      },
      builtNationalProjects: {
        'p1:royal_academy': { civId: 'p1', cityId: 'city1', eraBuilt: 5 },
      },
    });
    const { state: next, expired } = expireNationalProjects(state, 8);
    expect(expired).toHaveLength(1);
    expect(expired[0]).toEqual({ civId: 'p1', cityId: 'city1', buildingId: 'royal_academy' });
    expect(next.builtNationalProjects?.['p1:royal_academy']).toBeUndefined();
    expect(fixtureValue(next.cities['city1']).buildings).not.toContain('royal_academy');
    expect(fixtureValue(next.cities['city1']).buildings).toContain('library');
  });

  it('#591 MR4: never expires a milestone NP (sacred_council), even far past the normal delta>=3 threshold', () => {
    const state = makeState({
      era: 20,
      cities: {
        city1: {
          id: 'city1', name: 'Rome', owner: 'p1', position: { q: 0, r: 0 },
          population: 3, food: 0, foodNeeded: 10,
          buildings: ['temple', 'sacred_council'],
          productionQueue: [], productionProgress: 0,
          ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'town',
        } as any,
      },
      builtNationalProjects: {
        'p1:sacred_council': { civId: 'p1', cityId: 'city1', eraBuilt: 3 },
      },
    });
    const { state: next, expired } = expireNationalProjects(state, 20);
    expect(expired).toHaveLength(0);
    expect(next.builtNationalProjects?.['p1:sacred_council']).toEqual({ civId: 'p1', cityId: 'city1', eraBuilt: 3 });
    expect(fixtureValue(next.cities['city1']).buildings).toContain('sacred_council');
  });
});

describe('manhattan_project milestone permanence (#545)', () => {
  it('is never expired by expireNationalProjects, even many eras after homeEra', () => {
    // No `civilizations` entry for p1 -- matches the sacred_council test above's
    // pattern exactly: with no civ, expireNationalProjects falls back to the
    // explicit second argument for currentEra rather than resolving era from an
    // empty techState.completed (which would derive era 1 and make this test
    // pass for the wrong reason -- "not enough eras elapsed" rather than
    // "milestone NPs are exempt from the delta>=3 expiry check").
    const state = makeState({
      era: 13, // homeEra (10) + 3 -- would expire a regular NP under the fade contract
      builtNationalProjects: {
        'p1:manhattan_project': { civId: 'p1', cityId: 'c1', eraBuilt: 10 },
      },
    });

    const { state: nextState, expired } = expireNationalProjects(state, 13);

    expect(expired).toHaveLength(0);
    expect(nextState.builtNationalProjects?.['p1:manhattan_project']).toEqual({ civId: 'p1', cityId: 'c1', eraBuilt: 10 });
  });

  it('clears Circular Manufacturing material choice when its host city loses the project or normalizes stale choices', async () => {
    const {
      chooseCircularManufacturingMaterial,
      getCircularManufacturingMaterial,
      normalizeNationalProjects,
      removeNationalProjectsHostedBy,
    } = await import('@/systems/national-project-system');
    const base = makeState({
      era: 12,
      cities: {
        c1: {
          id: 'c1', name: 'Rome', owner: 'p1', position: { q: 0, r: 0 },
          population: 5, food: 0, foodNeeded: 10,
          buildings: ['circular_manufacturing_network'],
          productionQueue: [], productionProgress: 0,
          ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'town',
        } as any,
      },
      builtNationalProjects: {
        'p1:circular_manufacturing_network': { civId: 'p1', cityId: 'c1', eraBuilt: 12 },
      },
    });

    const chosen = chooseCircularManufacturingMaterial(base, 'p1', 'aluminum');
    expect(getCircularManufacturingMaterial(chosen, 'p1')).toBe('aluminum');

    const afterCityLoss = removeNationalProjectsHostedBy(chosen, 'c1');
    expect(getCircularManufacturingMaterial(afterCityLoss, 'p1')).toBeUndefined();
    expect(afterCityLoss.nationalProjectChoices?.['p1:circular_manufacturing_network']).toBeUndefined();

    // Even if a legacy save retained nationalProjectChoices without builtNationalProjects,
    // the query returns undefined and normalizeNationalProjects strips the stale choice.
    const staleSave = { ...base, builtNationalProjects: {}, nationalProjectChoices: { 'p1:circular_manufacturing_network': 'aluminum' as const } };
    expect(getCircularManufacturingMaterial(staleSave, 'p1')).toBeUndefined();
    expect(normalizeNationalProjects(staleSave).nationalProjectChoices?.['p1:circular_manufacturing_network']).toBeUndefined();
  });

  it('ignores stale foreign city IDs in getReservedNationalProjectKeys and rejects eliminated civs in chooseCircularManufacturingMaterial', async () => {
    const { getReservedNationalProjectKeys, chooseCircularManufacturingMaterial } = await import('@/systems/national-project-system');
    const state = makeState({
      era: 12,
      civilizations: {
        p1: { id: 'p1', cities: ['c-foreign'], isEliminated: true } as any,
      },
      cities: {
        'c-foreign': {
          id: 'c-foreign', name: 'Foreign', owner: 'p2', position: { q: 0, r: 0 },
          population: 5, food: 0, foodNeeded: 10, buildings: [],
          productionQueue: ['manhattan_project'], productionProgress: 0,
          ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'town',
        } as any,
      },
      builtNationalProjects: {
        'p1:circular_manufacturing_network': { civId: 'p1', cityId: 'c-foreign', eraBuilt: 12 },
      },
      nationalProjectChoices: {
        'p1:circular_manufacturing_network': 'aluminum',
      },
    });

    expect(getReservedNationalProjectKeys(state, 'p1').has('p1:manhattan_project')).toBe(false);
    expect(() => chooseCircularManufacturingMaterial(state, 'p1', 'aluminum')).toThrow();
    const { getCircularManufacturingMaterial, getActiveNationalProjectsForCiv } = await import('@/systems/national-project-system');
    expect(getCircularManufacturingMaterial(state, 'p1')).toBeUndefined();
    expect(getActiveNationalProjectsForCiv(state, 'p1')).toEqual([]);
    expect(getNationalProjectCivYieldBonus(state, 'p1')).toEqual({});
    expect(normalizeNationalProjects(state).builtNationalProjects?.['p1:circular_manufacturing_network']).toBeUndefined();
  });

  it('treats non-finite eras as expired in getNationalProjectMultiplier and expireNationalProjects', async () => {
    const { getNationalProjectMultiplier, expireNationalProjects } = await import('@/systems/national-project-system');
    expect(getNationalProjectMultiplier(Number.NaN, 1)).toBe(0);
    expect(getNationalProjectMultiplier(2, Number.NaN)).toBe(0);

    const state = makeState({
      era: 2,
      cities: {
        c1: {
          id: 'c1', name: 'Rome', owner: 'p1', position: { q: 0, r: 0 },
          population: 5, food: 0, foodNeeded: 10,
          buildings: ['grand_bazaar'],
          productionQueue: [], productionProgress: 0,
          ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'town',
        } as any,
      },
      builtNationalProjects: {
        'p1:grand_bazaar': { civId: 'p1', cityId: 'c1', eraBuilt: Number.NaN },
      },
    });
    const res = expireNationalProjects(state);
    expect(res.expired).toEqual([{ civId: 'p1', cityId: 'c1', buildingId: 'grand_bazaar' }]);
    expect(res.state.builtNationalProjects?.['p1:grand_bazaar']).toBeUndefined();
    expect(getNationalProjectCivYieldBonus(state, 'p1')).toEqual({});
  });
});
