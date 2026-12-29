import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import type { GameState, HexCoord } from '@/core/types';
import { BUILDINGS, BUILDINGS as CityBuildings } from '@/domain/production/buildings.catalog';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import {
  getEligibleStrategicLaunchPlatforms,
  getLegalStrategicLaunchTargets,
  getStrategicLaunchLegality,
  isStrategicStrikeRetaliation,
} from '@/domain/superweapons/launch.queries';
import { hexKey } from '@/kernel/hex-utils';

function visibleAt(...coords: HexCoord[]) {
  return { tiles: Object.fromEntries(coords.map(c => [hexKey(c), 'visible' as const])), lastSeen: {} };
}

function makeState(overrides: Partial<GameState> = {}): GameState {
  return {
    turn: 1, era: 11, currentPlayer: 'p1',
    civilizations: {}, cities: {}, units: {},
    map: { width: 20, height: 20, tiles: {}, wrapsHorizontally: false, rivers: [] },
    minorCivs: {}, techDiscoveries: {}, completedLegendaryWonders: {},
    legendaryWonderProjects: {}, legendaryWonderHistory: { races: {}, completions: {} },
    diplomacyState: { relationships: {} }, pirateState: null, tradeRoutes: {},
    espionage: {}, embargoes: [], defensiveLeagues: [], gameOver: false, winner: null,
    settings: { superweapons: 'on' } as any, tribalVillages: {}, discoveredWonders: {}, wonderDiscoverers: {},
    idCounters: { nextUnitId: 0, nextCityId: 0, nextRouteId: 0 },
    ...overrides,
  } as GameState;
}

describe('getEligibleStrategicLaunchPlatforms', () => {
  it('is empty with no cities or units', () => {
    expect(getEligibleStrategicLaunchPlatforms(makeState(), 'p1')).toEqual([]);
  });

  it('includes an owned city with a missile_silo, keyed off the typed field not the id', () => {
    const state = makeState({
      cities: { c1: { id: 'c1', name: 'C1', owner: 'p1', position: { q: 2, r: 3 }, buildings: ['missile_silo'] } as any },
    });
    const platforms = getEligibleStrategicLaunchPlatforms(state, 'p1');
    expect(platforms).toEqual([
      { kind: 'building', cityId: 'c1', buildingId: 'missile_silo', position: { q: 2, r: 3 }, range: 'unlimited' },
    ]);
  });

  it('excludes a missile_silo city owned by another civ', () => {
    const state = makeState({
      cities: { c1: { id: 'c1', name: 'C1', owner: 'p2', position: { q: 2, r: 3 }, buildings: ['missile_silo'] } as any },
    });
    expect(getEligibleStrategicLaunchPlatforms(state, 'p1')).toEqual([]);
  });

  it('excludes a city with no capability-granting building', () => {
    const state = makeState({
      cities: { c1: { id: 'c1', name: 'C1', owner: 'p1', position: { q: 2, r: 3 }, buildings: ['nuclear_arsenal'] } as any },
    });
    expect(getEligibleStrategicLaunchPlatforms(state, 'p1')).toEqual([]);
  });

  it('includes an owned missile_submarine unit at its current position', () => {
    const state = makeState({
      units: { u1: { id: 'u1', type: 'missile_submarine', owner: 'p1', position: { q: 5, r: 5 } } as any },
    });
    expect(getEligibleStrategicLaunchPlatforms(state, 'p1')).toEqual([
      { kind: 'unit', unitId: 'u1', unitType: 'missile_submarine', position: { q: 5, r: 5 }, range: 4 },
    ]);
  });

  it('excludes a missile_submarine owned by another civ', () => {
    const state = makeState({
      units: { u1: { id: 'u1', type: 'missile_submarine', owner: 'p2', position: { q: 5, r: 5 } } as any },
    });
    expect(getEligibleStrategicLaunchPlatforms(state, 'p1')).toEqual([]);
  });

  it('excludes a unit type with no strategicLaunchPlatform capability', () => {
    const state = makeState({
      units: { u1: { id: 'u1', type: 'submarine', owner: 'p1', position: { q: 5, r: 5 } } as any },
    });
    expect(getEligibleStrategicLaunchPlatforms(state, 'p1')).toEqual([]);
  });

  it('combines building and unit platforms across multiple cities/units', () => {
    const state = makeState({
      cities: { c1: { id: 'c1', name: 'C1', owner: 'p1', position: { q: 0, r: 0 }, buildings: ['missile_silo'] } as any },
      units: { u1: { id: 'u1', type: 'missile_submarine', owner: 'p1', position: { q: 5, r: 5 } } as any },
    });
    expect(getEligibleStrategicLaunchPlatforms(state, 'p1')).toHaveLength(2);
  });

  it('returns empty when superweapons is off, even with a real missile_silo (#545 MR7)', () => {
    const state = makeState({
      cities: { c1: { id: 'c1', name: 'C1', owner: 'p1', position: { q: 2, r: 3 }, buildings: ['missile_silo'] } as any },
      settings: { superweapons: 'off' } as any,
    });
    expect(getEligibleStrategicLaunchPlatforms(state, 'p1')).toEqual([]);
  });
});

import type { Civilization } from '@/core/types';

const AT_WAR_WITH_P2 = { relationships: {}, treaties: [], events: [], atWarWith: ['p2'], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 0, protectionTimers: [], peakCities: 0, peakMilitary: 0 } };
const AT_PEACE = { relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 0, protectionTimers: [], peakCities: 0, peakMilitary: 0 } };
const TARGET_POS = { q: 3, r: 3 };

function makeCiv(overrides: Partial<Civilization> = {}): Civilization {
  return {
    id: 'p1', name: 'P1', color: '#fff', isHuman: true, civType: 'generic',
    cities: [], units: [], gold: 0, visibility: { tiles: {}, lastSeen: {} }, score: 0,
    techState: { completed: [], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} as any },
    diplomacy: AT_PEACE,
    ...overrides,
  } as Civilization;
}

// p1 can see the target city's tile unless a test overrides its visibility.
function makeLegalityState(overrides: Partial<GameState> = {}): GameState {
  return makeState({
    civilizations: {
      p1: makeCiv({ cities: ['c1'], visibility: visibleAt(TARGET_POS) }),
      p2: makeCiv({ id: 'p2', cities: [] }),
    },
    cities: {
      c1: { id: 'c1', name: 'C1', owner: 'p1', position: { q: 0, r: 0 }, buildings: ['missile_silo'] } as any,
      target: { id: 'target', name: 'Target', owner: 'p2', position: TARGET_POS } as any,
    },
    ...overrides,
  });
}

describe('getStrategicLaunchLegality', () => {
  const AT_WAR_WITH_P1 = { ...AT_PEACE, atWarWith: ['p1'] };

  it('is legal when arsenal >= 1, platform in range, discovered, and at war', () => {
    const state = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: ['c1'], visibility: visibleAt(TARGET_POS), strategicArsenal: 1, diplomacy: AT_WAR_WITH_P2 }),
        p2: makeCiv({ id: 'p2', cities: [], diplomacy: AT_WAR_WITH_P1 }),
      },
    });
    const result = getStrategicLaunchLegality(state, 'p1', 'target');
    expect(result.ok).toBe(true);
  });

  it('rejects an unknown target city', () => {
    const result = getStrategicLaunchLegality(makeLegalityState(), 'p1', 'nobody');
    expect(result).toEqual({ ok: false, reason: 'unknown-target-city' });
  });

  it('rejects with no-arsenal when strategicArsenal is 0/absent, all else legal', () => {
    const state = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: ['c1'], visibility: visibleAt(TARGET_POS), diplomacy: AT_WAR_WITH_P2 }),
        p2: makeCiv({ id: 'p2', cities: [], diplomacy: AT_WAR_WITH_P1 }),
      },
    });
    expect(getStrategicLaunchLegality(state, 'p1', 'target')).toEqual({ ok: false, reason: 'no-arsenal' });
  });

  it('rejects with not-at-war when arsenal/platform/discovery are all satisfied but not at war', () => {
    const state = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: ['c1'], visibility: visibleAt(TARGET_POS), strategicArsenal: 1 }),
        p2: makeCiv({ id: 'p2', cities: [] }),
      },
    });
    expect(getStrategicLaunchLegality(state, 'p1', 'target')).toEqual({ ok: false, reason: 'not-at-war' });
  });

  it('rejects with target-not-discovered when the target city has not been explored', () => {
    const state = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: ['c1'], visibility: { tiles: {}, lastSeen: {} }, strategicArsenal: 1, diplomacy: AT_WAR_WITH_P2 }),
        p2: makeCiv({ id: 'p2', cities: [], diplomacy: AT_WAR_WITH_P1 }),
      },
    });
    expect(getStrategicLaunchLegality(state, 'p1', 'target')).toEqual({ ok: false, reason: 'target-not-discovered' });
  });

  it('rejects with no-eligible-platform when arsenal/war/discovery are satisfied but no platform is in range', () => {
    const state = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: ['c1'], visibility: visibleAt(TARGET_POS), strategicArsenal: 1, diplomacy: AT_WAR_WITH_P2 }),
        p2: makeCiv({ id: 'p2', cities: [], diplomacy: AT_WAR_WITH_P1 }),
      },
      cities: {
        // no silo/sub anywhere -- c1 has no capability-granting building
        c1: { id: 'c1', name: 'C1', owner: 'p1', position: { q: 0, r: 0 }, buildings: [] } as any,
        target: { id: 'target', name: 'Target', owner: 'p2', position: TARGET_POS } as any,
      },
    });
    expect(getStrategicLaunchLegality(state, 'p1', 'target')).toEqual({ ok: false, reason: 'no-eligible-platform' });
  });

  it('rejects with no-eligible-platform when a submarine platform exists but is out of range', () => {
    const farTarget = { q: 30, r: 0 };
    const state = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: [], visibility: visibleAt(farTarget), strategicArsenal: 1, diplomacy: AT_WAR_WITH_P2 }),
        p2: makeCiv({ id: 'p2', cities: [], diplomacy: AT_WAR_WITH_P1 }),
      },
      cities: {
        target: { id: 'target', name: 'Target', owner: 'p2', position: farTarget } as any,
      },
      units: {
        u1: { id: 'u1', type: 'missile_submarine', owner: 'p1', position: { q: 0, r: 0 } } as any,
      },
    });
    expect(getStrategicLaunchLegality(state, 'p1', 'target')).toEqual({ ok: false, reason: 'no-eligible-platform' });
  });

  it('rejects a hostile city-state target whose owner is not a major civilization', () => {
    const state = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: ['c1'], visibility: visibleAt(TARGET_POS), strategicArsenal: 1, diplomacy: { ...AT_PEACE, atWarWith: ['mc-1'] } }),
      },
      cities: {
        c1: { id: 'c1', name: 'C1', owner: 'p1', position: { q: 0, r: 0 }, buildings: ['missile_silo'] } as any,
        csTarget: { id: 'csTarget', name: 'Minor City', owner: 'mc-1', position: TARGET_POS } as any,
      },
    });
    expect(getStrategicLaunchLegality(state, 'p1', 'csTarget')).toEqual({ ok: false, reason: 'unknown-target-city' });
    expect(getLegalStrategicLaunchTargets(state, 'p1')).toEqual([]);
  });

  it('excludes embarked unit platforms and rejects self-targeting even with corrupted atWarWith', () => {
    const embarkedState = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: [], visibility: visibleAt(TARGET_POS), strategicArsenal: 1, diplomacy: AT_WAR_WITH_P2 }),
        p2: makeCiv({ id: 'p2', cities: [], diplomacy: AT_WAR_WITH_P1 }),
      },
      cities: {
        target: { id: 'target', name: 'Target', owner: 'p2', position: TARGET_POS } as any,
      },
      units: {
        u1: { id: 'u1', type: 'missile_submarine', owner: 'p1', position: { q: 1, r: 0 }, transportId: 'ship-1' } as any,
      },
    });
    expect(getEligibleStrategicLaunchPlatforms(embarkedState, 'p1')).toEqual([]);
    expect(getStrategicLaunchLegality(embarkedState, 'p1', 'target')).toEqual({ ok: false, reason: 'no-eligible-platform' });

    const selfTarget = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: ['c1'], visibility: visibleAt({ q: 0, r: 0 }), strategicArsenal: 1, diplomacy: { ...AT_PEACE, atWarWith: ['p1'] } }),
      },
      cities: {
        c1: { id: 'c1', name: 'C1', owner: 'p1', position: { q: 0, r: 0 }, buildings: ['missile_silo'] } as any,
      },
    });
    expect(getStrategicLaunchLegality(selfTarget, 'p1', 'c1')).toEqual({ ok: false, reason: 'not-at-war' });
  });

  it('rejects eliminated launching or target civilizations', () => {
    const eliminatedActor = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: ['c1'], visibility: visibleAt(TARGET_POS), strategicArsenal: 1, diplomacy: AT_WAR_WITH_P2, isEliminated: true }),
        p2: makeCiv({ id: 'p2', cities: [], diplomacy: AT_WAR_WITH_P1 }),
      },
    });
    expect(getEligibleStrategicLaunchPlatforms(eliminatedActor, 'p1')).toEqual([]);
    expect(getStrategicLaunchLegality(eliminatedActor, 'p1', 'target')).toEqual({ ok: false, reason: 'no-arsenal' });

    const eliminatedTarget = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: ['c1'], visibility: visibleAt(TARGET_POS), strategicArsenal: 1, diplomacy: AT_WAR_WITH_P2 }),
        p2: makeCiv({ id: 'p2', cities: [], isEliminated: true, diplomacy: AT_WAR_WITH_P1 }),
      },
    });
    expect(getStrategicLaunchLegality(eliminatedTarget, 'p1', 'target')).toEqual({ ok: false, reason: 'unknown-target-city' });
  });
});

describe('isStrategicStrikeRetaliation (#545 MR4 §11)', () => {
  it('is false when the actor has never been struck by the target', () => {
    const state = makeLegalityState({
      civilizations: {
        p1: makeCiv({ diplomacy: AT_PEACE }),
        p2: makeCiv({ id: 'p2' }),
      },
    });
    expect(isStrategicStrikeRetaliation(state, 'p1', 'p2')).toBe(false);
  });

  it('is true when the target previously struck the actor', () => {
    const state = makeLegalityState({
      civilizations: {
        p1: makeCiv({ diplomacy: { ...AT_PEACE, strategicStrikesReceivedFrom: ['p2'] } }),
        p2: makeCiv({ id: 'p2' }),
      },
    });
    expect(isStrategicStrikeRetaliation(state, 'p1', 'p2')).toBe(true);
  });

  it('is false for an unknown or eliminated actor civ', () => {
    expect(isStrategicStrikeRetaliation(makeLegalityState(), 'nobody', 'p2')).toBe(false);
    const eliminated = makeLegalityState({
      civilizations: {
        p1: makeCiv({ isEliminated: true, diplomacy: { ...AT_PEACE, strategicStrikesReceivedFrom: ['p2'] } }),
        p2: makeCiv({ id: 'p2' }),
      },
    });
    expect(isStrategicStrikeRetaliation(eliminated, 'p1', 'p2')).toBe(false);
  });

  it('excludes dead and air-based units from getEligibleStrategicLaunchPlatforms', () => {
    const state = makeLegalityState({
      civilizations: { p1: makeCiv({ cities: [] }) },
      cities: {},
      units: {
        deadSub: { id: 'deadSub', type: 'missile_submarine', owner: 'p1', health: 0, position: { q: 1, r: 0 } } as any,
        nanSub: { id: 'nanSub', type: 'missile_submarine', owner: 'p1', health: Number.NaN, position: { q: 1, r: 0 } } as any,
        basedSub: { id: 'basedSub', type: 'missile_submarine', owner: 'p1', health: 100, airBase: { kind: 'city', cityId: 'c1' }, position: { q: 1, r: 0 } } as any,
      },
    });
    expect(getEligibleStrategicLaunchPlatforms(state, 'p1')).toEqual([]);
  });

  it('rejects self or eliminated target in isStrategicStrikeRetaliation', () => {
    const retaliationState = makeLegalityState({
      civilizations: {
        p1: makeCiv({ diplomacy: { ...AT_PEACE, strategicStrikesReceivedFrom: ['p1', 'p2'] } }),
        p2: makeCiv({ id: 'p2', isEliminated: true }),
      },
    });
    expect(isStrategicStrikeRetaliation(retaliationState, 'p1', 'p1')).toBe(false);
    expect(isStrategicStrikeRetaliation(retaliationState, 'p1', 'p2')).toBe(false);
  });
});

describe('getLegalStrategicLaunchTargets (#545 MR4 §14 stage 2)', () => {
  it('is empty when the actor has no eligible platform', () => {
    const state = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: [] }),
        p2: makeCiv({ id: 'p2' }),
      },
      cities: {
        target: { id: 'target', name: 'Target', owner: 'p2', position: TARGET_POS } as any,
      },
    });
    expect(getLegalStrategicLaunchTargets(state, 'p1')).toEqual([]);
  });

  it('includes only cities that pass getStrategicLaunchLegality, excluding an at-peace civ', () => {
    const atPeacePos = { q: 10, r: 10 };
    const state = makeLegalityState({
      civilizations: {
        p1: makeCiv({ cities: ['c1'], visibility: { tiles: { ...visibleAt(TARGET_POS).tiles, ...visibleAt(atPeacePos).tiles }, lastSeen: {} }, strategicArsenal: 1, diplomacy: AT_WAR_WITH_P2 }),
        p2: makeCiv({ id: 'p2', cities: [], diplomacy: { ...AT_PEACE, atWarWith: ['p1'] } }),
        p3: makeCiv({ id: 'p3', cities: [] }),
      },
      cities: {
        c1: { id: 'c1', name: 'C1', owner: 'p1', position: { q: 0, r: 0 }, buildings: ['missile_silo'] } as any,
        target: { id: 'target', name: 'Target', owner: 'p2', position: TARGET_POS } as any,
        atPeaceCity: { id: 'atPeaceCity', name: 'AtPeace', owner: 'p3', position: atPeacePos } as any,
      },
    });
    const targets = getLegalStrategicLaunchTargets(state, 'p1');
    expect(targets.map(c => c.id)).toEqual(['target']);
  });
});

import { foundCity } from '@/domain/cities/city-founding.commands';
import { getAvailableBuildings } from '@/domain/cities/availability.queries';
import { completeCityProductionItem } from '@/domain/cities/production-completion.commands';
import { generateMap } from '@/engine/worldgen/map-generator';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function makeTestCity(seed: string) {
  const map = generateMap(30, 30, seed);
  const landTile = Object.values(map.tiles).find(tile => tile.terrain === 'grassland')!;
  const city = foundCity('p1', landTile.coord, map, mkC());
  return { map, city };
}

describe('warhead production item (#545)', () => {
  it('is gated by nuclear-weapons + uranium, repeatable, arsenal-capacity gated, zero yields', () => {
    const warhead = CityBuildings.warhead;
    expect(fixtureValue(warhead).techRequired).toBe('nuclear-weapons');
    expect(fixtureValue(warhead).resourceRequired).toEqual(['uranium']);
    expect(fixtureValue(warhead).consumedOnCompletion).toBe(true);
    expect(fixtureValue(warhead).arsenalCapacityGated).toBe(true);
    expect(fixtureValue(warhead).uniquePerEmpire).toBeUndefined();
    expect(fixtureValue(warhead).nationalProject).toBeUndefined();
    expect(fixtureValue(warhead).yields).toEqual({ food: 0, production: 0, gold: 0, science: 0 });
  });

  it('getAvailableBuildings: warhead is available when arsenalStatus is omitted (skips the gate)', () => {
    const { map, city } = makeTestCity('warhead-gate-omitted');
    const available = getAvailableBuildings(city, ['nuclear-weapons'], map);
    expect(available.some(b => b.id === 'warhead')).toBe(true);
  });

  it('getAvailableBuildings: warhead is hidden when Manhattan Project is unbuilt', () => {
    const { map, city } = makeTestCity('warhead-no-manhattan');
    const available = getAvailableBuildings(city, ['nuclear-weapons'], map, undefined, undefined, undefined, undefined, { hasManhattanProject: false, atCapacity: false });
    expect(available.some(b => b.id === 'warhead')).toBe(false);
  });

  it('getAvailableBuildings: warhead is hidden when at arsenal capacity', () => {
    const { map, city } = makeTestCity('warhead-at-capacity');
    const available = getAvailableBuildings(city, ['nuclear-weapons'], map, undefined, undefined, undefined, undefined, { hasManhattanProject: true, atCapacity: true });
    expect(available.some(b => b.id === 'warhead')).toBe(false);
  });

  it('getAvailableBuildings: warhead is available when Manhattan Project is done and under capacity', () => {
    const { map, city } = makeTestCity('warhead-under-capacity');
    const available = getAvailableBuildings(city, ['nuclear-weapons'], map, undefined, undefined, undefined, undefined, { hasManhattanProject: true, atCapacity: false });
    expect(available.some(b => b.id === 'warhead')).toBe(true);
  });

  it('completeCityProductionItem: completing warhead fires completedBuilding but never persists into city.buildings', () => {
    const { city } = makeTestCity('warhead-complete');
    city.productionQueue = ['warhead'];
    city.productionProgress = 260;
    const result = completeCityProductionItem(city, 'warhead');
    expect(result.completedBuilding).toBe('warhead');
    expect(result.city.buildings).not.toContain('warhead');
  });

  it('completeCityProductionItem: warhead is immediately re-completable (queue it twice in a row)', () => {
    const { city } = makeTestCity('warhead-complete-twice');
    city.productionQueue = ['warhead', 'warhead'];
    city.productionProgress = 260;
    const first = completeCityProductionItem(city, 'warhead');
    const second = completeCityProductionItem(first.city, 'warhead');
    expect(first.completedBuilding).toBe('warhead');
    expect(second.completedBuilding).toBe('warhead');
    expect(second.city.buildings).not.toContain('warhead');
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('arsenalStatus threading into idle-cities.queries.ts (#545)', () => {
  // Fourth review-pass finding, during execution: getIdleCityIds's real semantics
  // are "empty queue AND has *any* buildable option" (a recommendation signal, not
  // "literally nothing to build") -- since baseline units like warrior/scout/worker
  // carry no tech gate at all, a city always has *something* buildable regardless of
  // warhead's gate state, so this function (and getRecommendedIdleCityChoice, which
  // picks the single lowest-turns/cost candidate -- warhead's 260 cost never wins
  // against a starter unit) can never behaviorally isolate warhead's gate. Verified
  // empirically while writing this test: an under-capacity scenario and an
  // at-capacity scenario produced identical getIdleCityIds output either way. The
  // underlying gate logic itself is already exhaustively covered by Task 6's direct
  // getAvailableBuildings tests; what's left to verify here is narrower and honest:
  // that these two call sites actually pass arsenalStatus through at all, checked
  // structurally (this repo already has precedent for a readFileSync source-grep
  // test, tests/application/architecture-boundaries.test.ts).
  //
  // #545 MR6 Task 9: the two inline { hasManhattanProject, atCapacity } literals
  // this test used to assert by name were consolidated into a single shared
  // getArsenalStatus(state, civId) call (also now treaty-cap-aware) -- updated
  // to assert the new, better structure instead of the old duplicated pattern.
  it('getIdleCityIds and getRecommendedIdleCityChoice both compute and pass arsenalStatus to getAvailableBuildings', () => {
    // #1220: getRecommendedIdleCityChoice no longer assembles its own getAvailableBuildings call; it reads
    // getQueueableProductionForCity (queueable-production.queries.ts), which is the one place the arsenal gate is
    // threaded for the panel, the recommendation and the enqueue. getIdleCityIds keeps its own call.
    for (const [file, expectedSites] of [
      ['idle-cities.queries.ts', 1],
      ['queueable-production.queries.ts', 1],
    ] as const) {
      const source = readFileSync(resolve(__dirname, '../../../src/domain/cities', file), 'utf-8');
      const callSites = source.split('getAvailableBuildings(').slice(1);
      expect(callSites.length, file).toBe(expectedSites);
      for (const callSite of callSites) {
        // The helper nests calls inside the argument list, so look at the whole call (up to its closing `);`).
        const argsBlock = callSite.slice(0, callSite.indexOf(');'));
        expect(argsBlock, file).toMatch(/arsenalStatus|getArsenalStatus/);
      }
      expect(source, file).toMatch(/getArsenalStatus/);
    }
    const planning = readFileSync(resolve(__dirname, '../../../src/domain/cities/idle-cities.queries.ts'), 'utf-8');
    expect(planning).toMatch(/getQueueableProductionForCity\(state, cityId\)/);
  });
});

describe('strategic launch platform wiring (#545)', () => {
  it('missile_silo has unlimited-range strategicLaunchPlatform', () => {
    expect(fixtureValue(BUILDINGS.missile_silo).strategicLaunchPlatform).toEqual({ range: 'unlimited' });
  });

  it('missile_submarine has range-4 strategicLaunchPlatform, existing attackProfile untouched', () => {
    const def = UNIT_DEFINITIONS.missile_submarine;
    expect(def.strategicLaunchPlatform).toEqual({ range: 4 });
    expect(def.attackProfile).toEqual({ kind: 'ranged', range: 3, targets: ['unit', 'city'] });
  });
});
