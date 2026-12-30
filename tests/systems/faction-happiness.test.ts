import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import type { GameState, City, HexCoord } from '@/core/types';
import { EventBus } from '@/kernel/event-bus';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { computeUnrestPressure, getUnrestPressureBreakdown } from '@/systems/faction-pressure';
import { getFederalismRemittanceLoss } from '@/systems/faction-federalism';
import { processFactionTurn } from '@/systems/faction-system';

function addBuilding(state: GameState, cityId: string, buildingId: string): GameState {
  const city = state.cities[cityId];
  return {
    ...state,
    cities: { ...state.cities, [cityId]: { ...fixtureValue(city), buildings: [...fixtureValue(city).buildings, buildingId] } },
  };
}
import { getEraAdvancementTechs } from '@/domain/research/civilization-era.queries';

function completedTechsForEra(era: number): string[] {
  return Array.from({ length: Math.max(0, era - 1) }, (_, index) => index + 2)
    .flatMap(candidate => {
      const techs = getEraAdvancementTechs(candidate);
      const required = Math.ceil(techs.length * (candidate <= 3 ? 0.5 : candidate <= 8 ? 0.6 : 0.55));
      return techs.slice(0, required).map(tech => tech.id);
    });
}

function makeCity(id: string, owner: string, position: HexCoord, overrides: Partial<City> = {}): City {
  return {
    id, name: id, owner, position,
    population: 4, food: 0, foodNeeded: 20,
    buildings: [], productionQueue: [], productionProgress: 0,
    ownedTiles: [], workedTiles: [],
    focus: 'balanced', maturity: 'outpost',
    grid: [[null]], gridSize: 3,
    unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
    ...overrides,
  } as City;
}

function makeMinimalState({
  cityCount = 1,
  cityPosition = { q: 0, r: 0 } as HexCoord,
  atWarCount = 0,
  era = 2,
  silkOwned = false,
}: {
  cityCount?: number;
  cityPosition?: HexCoord;
  atWarCount?: number;
  era?: number;
  silkOwned?: boolean;
} = {}): GameState {
  const civId = 'player';
  const cities: Record<string, City> = {};
  const cityIds: string[] = [];

  // Capital at (0,0) — must be first in cities array (cities[0] = capital by convention)
  const capital = makeCity('capital', civId, { q: 0, r: 0 });
  cities['capital'] = capital;
  cityIds.push('capital');

  for (let i = 1; i <= cityCount; i++) {
    const city = makeCity(`city-${i}`, civId, cityPosition);
    cities[`city-${i}`] = city;
    cityIds.push(`city-${i}`);
  }

  const atWarWith: string[] = [];
  for (let i = 0; i < atWarCount; i++) atWarWith.push(`enemy-${i}`);

  const tiles: Record<string, unknown> = {
    '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null, owner: civId },
  };
  let capitalOwnedTiles: HexCoord[] = [{ q: 0, r: 0 }];

  if (silkOwned) {
    tiles['1,0'] = { coord: { q: 1, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: 'silk', improvement: 'plantation', improvementTurnsLeft: 0, hasRiver: false, wonder: null, owner: civId };
    capitalOwnedTiles = [...capitalOwnedTiles, { q: 1, r: 0 }];
    cities['capital'] = { ...capital, ownedTiles: capitalOwnedTiles };
  }

  const dipState = createDiplomacyState([civId], civId);

  return {
    turn: 10, era,
    currentPlayer: civId,
    map: { width: 20, height: 20, tiles, wrapsHorizontally: false, rivers: [] },
    cities,
    civilizations: {
      [civId]: {
        id: civId, civType: 'rome', name: 'Rome',
        cities: cityIds, units: [], gold: 50,
        techState: { completed: [...completedTechsForEra(era), ...(silkOwned ? ['irrigation'] : [])], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} },
        diplomacy: { ...dipState, atWarWith },
        visibility: { tiles: {} },
      },
    },
    units: {}, barbarianCamps: {}, minorCivs: {}, marketplace: null,
  } as unknown as GameState;
}

describe('computeUnrestPressure with happiness', () => {
  it('test 17: ownerHappiness=3 reduces pressure by 6', () => {
    const state = makeMinimalState({ cityCount: 1 });
    const pressureWithout = computeUnrestPressure('city-1', state, 0);
    const pressureWith = computeUnrestPressure('city-1', state, 3);
    // Pressure reduced by 6, floored at 0
    expect(pressureWith).toBe(Math.max(0, pressureWithout - 6));
  });

  it('test 18: high-pressure city with 3 happiness luxuries has pressure reduced by 6', () => {
    // Many cities + wars = high pressure
    const state = makeMinimalState({ cityCount: 8, cityPosition: { q: 20, r: 0 }, atWarCount: 3, era: 2 });
    const pressureBase = computeUnrestPressure('city-1', state, 0);
    const pressureHappy = computeUnrestPressure('city-1', state, 3);
    expect(pressureBase).toBeGreaterThan(0);
    expect(pressureHappy).toBe(Math.max(0, pressureBase - 6));
  });

  it('test 19: pressure with 0 happiness vs 3 happiness differs by 6', () => {
    const state = makeMinimalState({ cityCount: 10, atWarCount: 2, era: 2 });
    const pressureZeroHappy = computeUnrestPressure('city-1', state, 0);
    const pressureThreeHappy = computeUnrestPressure('city-1', state, 3);
    expect(pressureZeroHappy - pressureThreeHappy).toBe(6);
  });

  it('test 20: omitting ownerHappiness arg defaults to 0', () => {
    const state = makeMinimalState({ cityCount: 8, cityPosition: { q: 20, r: 0 }, atWarCount: 3, era: 2 });
    expect(computeUnrestPressure('city-1', state)).toBe(computeUnrestPressure('city-1', state, 0));
    expect(computeUnrestPressure('city-1', state)).toBeGreaterThan(0);
  });

  it('pressure cannot go negative (clamped to 0)', () => {
    const state = makeMinimalState({ cityCount: 1 });
    // With 50 happiness → -100 pressure reduction; should be clamped to 0
    const pressure = computeUnrestPressure('city-1', state, 50);
    expect(pressure).toBeGreaterThanOrEqual(0);
  });
});

describe('processFactionTurn with happiness', () => {
  it('silk owned: the happiness is enough to prevent unrest at a borderline threshold', () => {
    // One luxury is worth -2 pressure, so the base must sit at most 2 above the trigger.
    const borderline = { cityCount: 8, cityPosition: { q: 14, r: 0 }, atWarCount: 3, era: 2 };
    const without = processFactionTurn(makeMinimalState(borderline), new EventBus());
    const withSilk = processFactionTurn(makeMinimalState({ ...borderline, silkOwned: true }), new EventBus());
    expect(fixtureValue(without.cities['city-1']).unrestLevel).toBe(1);
    expect(fixtureValue(withSilk.cities['city-1']).unrestLevel).toBe(0);
  });

  it('beast-slayer\'s feast (MR3 hunt crisis): +2 happiness -> -4 pressure is enough to prevent unrest at a borderline threshold', () => {
    // Engineered so base pressure (distance 20 capped + war 24 capped + overextension 9 = 53) sits just
    // above UNREST_TRIGGER_PRESSURE (50) — the feast's -4 pressure (49 <= 50) should be the
    // difference between unrest starting and not.
    const base = makeMinimalState({ cityCount: 8, cityPosition: { q: 20, r: 0 }, atWarCount: 3, era: 2 });
    const bus = new EventBus();

    const withoutFeast = processFactionTurn(base, bus);
    expect(fixtureValue(withoutFeast.cities['city-1']).unrestLevel).toBe(1);

    const withFeast: GameState = {
      ...base,
      civilizations: {
        ...base.civilizations,
        player: { ...fixtureValue(base.civilizations.player), feastUntilTurn: base.turn + 5 },
      },
    };
    const result = processFactionTurn(withFeast, bus);
    expect(fixtureValue(result.cities['city-1']).unrestLevel).toBe(0);
  });
});

describe('#919 MR2 — Courthouse row composes additively with happiness offsets', () => {
  it('Courthouse relief and a temple offset stack without double-counting', () => {
    // 8 civ cities (cityCount 7 + capital), city-1 9 hexes out: overext 6, dist 8,
    // rawSprawl 14, courthouse relief round(0.5*8) + min(3,6) = 7.
    const base = makeMinimalState({ cityCount: 7, cityPosition: { q: 9, r: 0 }, era: 2 });
    const withCh = addBuilding(base, 'city-1', 'courthouse');
    const withChTemple = addBuilding(withCh, 'city-1', 'temple');

    const pBase = computeUnrestPressure('city-1', base, 2);       // 2 luxury happiness -> -4 row
    const pCh = computeUnrestPressure('city-1', withCh, 2);
    const pChTemple = computeUnrestPressure('city-1', withChTemple, 2);

    expect(pBase - pCh).toBe(7);       // courthouse alone removes 7
    expect(pCh - pChTemple).toBe(2);   // temple adds a further -2, independent of the courthouse row
  });

  it('returns empty unrest pressure breakdown for eliminated civs and 0 remittance loss for non-finite gold', () => {
    const base = makeMinimalState({ cityCount: 7, cityPosition: { q: 9, r: 0 }, era: 2 });
    const elim: GameState = {
      ...base,
      civilizations: {
        ...base.civilizations,
        player: { ...fixtureValue(base.civilizations.player), isEliminated: true },
      },
    };
    expect(getUnrestPressureBreakdown('city-1', elim, 0)).toEqual([]);
    expect(getFederalismRemittanceLoss(Number.NaN)).toBe(0);
    expect(getFederalismRemittanceLoss(Number.POSITIVE_INFINITY)).toBe(0);
  });
});
