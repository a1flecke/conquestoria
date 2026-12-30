import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import type { GameState, City, HexCoord } from '@/core/types';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { getEraAdvancementTechs } from '@/domain/research/civilization-era.queries';
import { getUnrestRecommendations, getTopUnrestLever } from '@/systems/unrest-guidance';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

function completedTechsForEra(era: number): string[] {
  return Array.from({ length: Math.max(0, era - 1) }, (_, index) => index + 2)
    .flatMap(candidate => {
      const techs = getEraAdvancementTechs(candidate);
      const required = Math.ceil(techs.length * (candidate <= 3 ? 0.5 : candidate <= 8 ? 0.6 : 0.55));
      return techs.slice(0, required).map(tech => tech.id);
    });
}

function hexKey(coord: HexCoord): string {
  return `${coord.q},${coord.r}`;
}

function makeCity(id: string, owner: string, position: HexCoord, overrides: Partial<City> = {}): City {
  return {
    id, name: id, owner, position,
    population: 4, food: 0, foodNeeded: 20,
    buildings: [], productionQueue: [], productionProgress: 0,
    ownedTiles: [], workedTiles: [],
    focus: 'balanced', maturity: 'outpost',
    unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
    ...overrides,
  };
}

interface MakeStateOpts {
  cityCount?: number;
  cityPosition?: HexCoord;
  capitalPosition?: HexCoord;
  conquestTurn?: number;
  spyUnrestBonus?: number;
  atWarCount?: number;
  era?: number;
  completed?: string[];
  cityBuildings?: string[];
  spareMilitaryUnitAt?: HexCoord;
  criticalEconomy?: boolean;
  revoltingNeighborAt?: HexCoord;
}

function makeState(opts: MakeStateOpts = {}): WorkingState {
  const {
    cityCount = 1,
    cityPosition = { q: 0, r: 0 },
    capitalPosition = { q: 0, r: 0 },
    conquestTurn,
    spyUnrestBonus = 0,
    atWarCount = 0,
    era = 2,
    completed,
    cityBuildings = [],
    spareMilitaryUnitAt,
    criticalEconomy = false,
    revoltingNeighborAt,
  } = opts;
  const civId = 'player';
  const city = makeCity('city-1', civId, cityPosition, { conquestTurn, spyUnrestBonus, buildings: [...cityBuildings], unrestLevel: 1 });
  const capital = makeCity('capital', civId, capitalPosition, { name: 'Capital' });
  const cities: Record<string, City> = { [capital.id]: capital, [city.id]: city };
  for (let i = 2; i <= cityCount; i++) {
    cities[`city-${i}`] = makeCity(`city-${i}`, civId, { q: i * 2, r: 0 });
  }
  if (revoltingNeighborAt) {
    cities['revolt-neighbor'] = makeCity('revolt-neighbor', civId, revoltingNeighborAt, { unrestLevel: 2, unrestTurns: 5 });
  }

  const units: WorkingState['units'] = {};
  if (spareMilitaryUnitAt) {
    units['spare-1'] = {
      id: 'spare-1', type: 'warrior', owner: civId, position: spareMilitaryUnitAt,
      movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
  }

  const tiles = Object.fromEntries(
    Object.values(cities).map(c => [hexKey(c.position), {
      coord: c.position, terrain: 'plains', elevation: 'lowland', resource: null,
      improvement: 'none', owner: civId, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    }]),
  );

  const state: WorkingState = {
    turn: 10,
    era,
    currentPlayer: civId,
    gameOver: false,
    winner: null,
    map: { width: 40, height: 40, tiles, wrapsHorizontally: false, rivers: [] },
    units,
    cities,
    civilizations: {
      [civId]: {
        id: civId, name: 'Player', color: '#4a90d9', isHuman: true, civType: 'egypt',
        cities: Object.keys(cities), units: Object.keys(units),
        techState: {
          completed: completed ?? completedTechsForEra(era),
          currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as never,
        },
        gold: 100, visibility: { tiles: {} }, score: 0,
        diplomacy: {
          ...createDiplomacyState(['player', 'ai-1', 'ai-2', 'ai-3'], 'player'),
          atWarWith: Array.from({ length: atWarCount }, (_, i) => `ai-${i + 1}`),
        },
      },
      'ai-1': {
        id: 'ai-1', name: 'Opponent', color: '#d94a4a', isHuman: false, civType: 'rome',
        cities: [], units: [],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as never },
        gold: 100, visibility: { tiles: {} }, score: 0,
        diplomacy: createDiplomacyState(['player', 'ai-1', 'ai-2', 'ai-3'], 'ai-1'),
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: {
      mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0,
      tutorialEnabled: false, advisorsEnabled: {} as never, councilTalkLevel: 'normal',
    },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
  } as WorkingState;

  if (criticalEconomy) {
    // normalizeEconomyStatus() recomputes strainLevel from unpaidMaintenance, so a large
    // unpaid figure is enough to force 'critical' regardless of the other fields.
    state.economyStatusByCiv = { player: { unpaidMaintenance: 999 } as never };
  }
  return state;
}

describe('unrest-guidance', () => {
  it('#927: distance pressure recommends Military Logistics only after its prerequisite roads and tactics exist', () => {
    const state = makeState({
      cityPosition: { q: 10, r: 0 },
      completed: ['road-building', 'tactics'],
    });

    const rec = getUnrestRecommendations('city-1', state)
      .find(recommendation => recommendation.rowLabel === 'Distance from capital');
    expect(rec?.kind).toBe('research-military-logistics');
    expect(rec?.availability).toBe('research-first');
  });

  it('#927: distance pressure recommends an owned road connection only when the player can build one', () => {
    const state = makeState({
      cityPosition: { q: 10, r: 0 },
      completed: ['road-building', 'tactics', 'military-logistics'],
    });
    for (let q = 1; q < 10; q++) {
      owned(state, 'map').tiles[`${q},0`] = {
        coord: { q, r: 0 }, terrain: 'plains', elevation: 'lowland', resource: null,
        improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
    }

    expect(getUnrestRecommendations('city-1', state)
      .find(recommendation => recommendation.rowLabel === 'Distance from capital')?.kind)
      .toBe('connect-city-road-network');

    owned(state, 'map').tiles['5,0'] = { ...draftOf(state.map.tiles['5,0']!), terrain: 'coast' };
    expect(getUnrestRecommendations('city-1', state)
      .some(recommendation => recommendation.kind === 'connect-city-road-network')).toBe(false);
  });

  it('Empire overextension → research-magistracy (research-first) when code-of-laws done but magistracy not', () => {
    const state = makeState({ cityCount: 12, era: 2, completed: ['tribal-council', 'code-of-laws'] });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Empire overextension');
    expect(rec?.kind).toBe('research-magistracy');
    expect(rec?.availability).toBe('research-first');
  });

  it('NEGATIVE: Empire overextension does NOT yield build-courthouse before magistracy', () => {
    const state = makeState({ cityCount: 12, era: 2, completed: ['tribal-council', 'code-of-laws'] });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Empire overextension');
    expect(rec?.kind).not.toBe('build-courthouse');
  });

  it('Empire overextension → build-courthouse (now) when magistracy done and city lacks one', () => {
    const state = makeState({ cityCount: 12, era: 2, completed: ['tribal-council', 'code-of-laws', 'magistracy'] });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Empire overextension');
    expect(rec?.kind).toBe('build-courthouse');
    expect(rec?.availability).toBe('now');
  });

  it('Empire overextension → garrison-unit when magistracy not researchable and a spare military unit exists', () => {
    const state = makeState({ cityCount: 12, era: 2, completed: ['tribal-council'], spareMilitaryUnitAt: { q: 20, r: 20 } });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Empire overextension');
    expect(rec?.kind).toBe('garrison-unit');
    expect(rec?.availability).toBe('now');
  });

  it('garrison-unit vs train-garrison-unit flips on whether a spare unit exists', () => {
    const withUnit = makeState({ cityCount: 12, era: 2, completed: ['tribal-council'], spareMilitaryUnitAt: { q: 20, r: 20 } });
    const without = makeState({ cityCount: 12, era: 2, completed: ['tribal-council'] });
    expect(getUnrestRecommendations('city-1', withUnit).find(r => r.rowLabel === 'Empire overextension')?.kind).toBe('garrison-unit');
    expect(getUnrestRecommendations('city-1', without).find(r => r.rowLabel === 'Empire overextension')?.kind).toBe('train-garrison-unit');
  });

  it('War weariness → make-peace (now) with params.warCivIds', () => {
    const state = makeState({ cityCount: 1, era: 2, atWarCount: 2 });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'War weariness');
    expect(rec?.kind).toBe('make-peace');
    expect(rec?.availability).toBe('now');
    expect((rec?.params as { warCivIds: string[] }).warCivIds).toHaveLength(2);
  });

  it('#1041: city-state war ids do not produce a War weariness / make-peace recommendation', () => {
    const state = makeState({ cityCount: 1, era: 2, atWarCount: 0 });
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['mc-athens', 'mc-sparta', 'mc-thebes'];
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.find(r => r.rowLabel === 'War weariness')).toBeUndefined();
    expect(recs.find(r => r.kind === 'make-peace')).toBeUndefined();
  });

  it('#1041: only major-civ ids reach params.warCivIds when a real major war is mixed in', () => {
    const state = makeState({ cityCount: 1, era: 2, atWarCount: 0 });
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['mc-athens', 'ai-2', 'mc-sparta'];
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'War weariness');
    expect(rec?.kind).toBe('make-peace');
    expect((rec?.params as { warCivIds: string[] }).warCivIds).toEqual(['ai-2']);
  });

  it('#926: war and recent conquest recommend Military Administration when Civil Service makes it buildable', () => {
    const state = makeState({ era: 3, atWarCount: 1, conquestTurn: 0, completed: [...completedTechsForEra(3), 'civil-service'] });
    expect(getUnrestRecommendations('city-1', state).filter(rec => rec.kind === 'build-military-administration')).toHaveLength(1);
  });

  it('#926: an unaffordable queued Administration keeps peace and settlement fallback guidance visible', () => {
    const state = makeState({
      era: 3,
      atWarCount: 1,
      conquestTurn: 0,
      completed: [...completedTechsForEra(3), 'civil-service'],
    });
    owned(state.cities, 'city-1').productionQueue = ['military-administration'];
    owned(state.civilizations, 'player').gold = 0;

    const kinds = getUnrestRecommendations('city-1', state).map(rec => rec.kind);

    expect(kinds).toContain('build-military-administration');
    expect(kinds).toContain('make-peace');
    expect(kinds).toContain('await-conquest-settle');
  });

  it('#926 NEGATIVE: without Civil Service, war and conquest keep their existing fallbacks', () => {
    const recs = getUnrestRecommendations('city-1', makeState({ atWarCount: 1, conquestTurn: 0 }));
    expect(recs.some(rec => rec.kind === 'build-military-administration')).toBe(false);
    expect(recs.some(rec => rec.kind === 'make-peace')).toBe(true);
    expect(recs.some(rec => rec.kind === 'await-conquest-settle')).toBe(true);
  });

  it('Recent conquest → await-conquest-settle (now) as the primary, with a research-constitutional-law note behind it', () => {
    const state = makeState({ cityCount: 1, era: 2, conquestTurn: 0 });
    state.turn = 5;
    const conquestRecs = getUnrestRecommendations('city-1', state).filter(r => r.rowLabel === 'Recent conquest');
    expect(conquestRecs.map(r => r.kind)).toEqual(['await-conquest-settle', 'research-constitutional-law']);
    expect(fixtureValue(conquestRecs[0]).availability).toBe('now');
    expect((fixtureValue(conquestRecs[0]).params as { turnsLeft: number }).turnsLeft).toBe(10); // 15 - (5 - 0)
    expect(fixtureValue(conquestRecs[1]).availability).toBe('research-first');
  });

  it('Recent conquest prefers Military Administration and omits the Constitutional Law note once that tech is done', () => {
    const state = makeState({ cityCount: 1, era: 2, conquestTurn: 0, completed: [...completedTechsForEra(6), 'constitutional-law'] });
    state.turn = 5;
    const conquestRecs = getUnrestRecommendations('city-1', state).filter(r => r.rowLabel === 'Recent conquest');
    expect(conquestRecs.map(r => r.kind)).toEqual(['build-military-administration']);
  });

  it('a courthouse recommendation is not repeated when both sprawl rows are present (dedupe by kind)', () => {
    // 20 cities (overextension row) + far from capital (distance row), magistracy done.
    const state = makeState({ cityCount: 20, era: 2, cityPosition: { q: 15, r: 0 }, completed: ['tribal-council', 'code-of-laws', 'magistracy'] });
    const rows = getUnrestRecommendations('city-1', state);
    expect(rows.filter(r => r.kind === 'build-courthouse')).toHaveLength(1);
  });

  it('Economic strain → fix-economy (now); only appears at era ≥ 3', () => {
    const state = makeState({ cityCount: 1, era: 3, criticalEconomy: true });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Economic strain');
    expect(rec?.kind).toBe('fix-economy');
    const era2 = makeState({ cityCount: 1, era: 2, criticalEconomy: true });
    expect(getUnrestRecommendations('city-1', era2).some(r => r.rowLabel === 'Economic strain')).toBe(false);
  });

  it('Enemy espionage → counter-espionage (now)', () => {
    const state = makeState({ cityCount: 1, era: 2, spyUnrestBonus: 10 });
    expect(getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Enemy espionage')?.kind).toBe('counter-espionage');
  });

  it('Uprising contagion → stabilise-contagion-source (now) with params.sourceCityId', () => {
    const state = makeState({ cityCount: 1, era: 2, cityPosition: { q: 0, r: 0 }, revoltingNeighborAt: { q: 2, r: 0 } });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Uprising contagion');
    expect(rec?.kind).toBe('stabilise-contagion-source');
    expect((rec?.params as { sourceCityId: string }).sourceCityId).toBe('revolt-neighbor');
  });

  it('NEGATIVE: no build-happiness-building for an Era-2 civ', () => {
    const state = makeState({ cityCount: 12, era: 2, completed: ['tribal-council', 'code-of-laws'] });
    expect(getUnrestRecommendations('city-1', state).some(r => r.kind === 'build-happiness-building')).toBe(false);
  });

  it('POSITIVE: build-happiness-building appears for an Era-3 civ with philosophy and no happiness building', () => {
    const state = makeState({ cityCount: 12, era: 3, completed: [...completedTechsForEra(3), 'philosophy'] });
    expect(getUnrestRecommendations('city-1', state).some(r => r.kind === 'build-happiness-building' && r.availability === 'now')).toBe(true);
  });

  it('getTopUnrestLever picks the largest row that is now-actionable', () => {
    // overextension 18 (research-first) vs war 24 (now) → make-peace wins.
    const state = makeState({ cityCount: 12, era: 2, atWarCount: 3, completed: ['tribal-council', 'code-of-laws'] });
    expect(getTopUnrestLever('city-1', state)?.kind).toBe('make-peace');
  });

  it('getTopUnrestLever falls through to the largest row when none are now-actionable', () => {
    const state = makeState({ cityCount: 12, era: 2, completed: ['tribal-council', 'code-of-laws'] });
    expect(getTopUnrestLever('city-1', state)?.kind).toBe('research-magistracy');
  });

  it('getTopUnrestLever falls back to appease-or-concede with no positive rows', () => {
    const state = makeState({ cityCount: 1, era: 2 });
    const top = getTopUnrestLever('city-1', state);
    expect(top?.kind).toBe('appease-or-concede');
    expect(top?.rowLabel).toBe('');
  });

  it('a courthoused city surfaces a different top lever than the same city un-courthoused', () => {
    // Sprawl-dominated: 20 cities + 15 hexes out, no wars → the overextension row leads.
    const base = makeState({
      cityCount: 20, era: 2, cityPosition: { q: 15, r: 0 },
      completed: ['tribal-council', 'code-of-laws', 'magistracy'],
    });
    const withCh: GameState = {
      ...base,
      cities: { ...base.cities, 'city-1': { ...fixtureValue(base.cities['city-1']), buildings: ['courthouse'] } },
    };
    expect(getTopUnrestLever('city-1', base)?.kind).toBe('build-courthouse');
    // Courthouse already built: the sprawl rows persist (residual floor) but the lever
    // for them is no longer "build one" — it changes to a garrison/train recommendation.
    expect(getTopUnrestLever('city-1', withCh)?.kind).not.toBe('build-courthouse');
  });
});

describe('#927 Regional Capital guidance', () => {
  it('recommends its research before the unlock and a build after the unlock', () => {
    const before = makeState({ cityPosition: { q: 10, r: 0 }, era: 4, completed: ['civil-service', 'philosophy'] });
    expect(getUnrestRecommendations('city-1', before).some(rec => rec.kind === 'research-regional-capital')).toBe(true);

    const after = makeState({ cityPosition: { q: 10, r: 0 }, era: 4, completed: [...completedTechsForEra(4), 'civil-service', 'philosophy', 'political-philosophy'] });
    expect(getUnrestRecommendations('city-1', after).some(rec => rec.kind === 'build-regional-capital')).toBe(true);
  });

  it('does not recommend a seat in a city where the shared residual leaves it no relief to provide', () => {
    const state = makeState({
      cityPosition: { q: 6, r: 0 },
      era: 4,
      completed: [...completedTechsForEra(4), 'civil-service', 'philosophy', 'political-philosophy'],
    });

    expect(getUnrestRecommendations('city-1', state).some(rec => rec.kind === 'build-regional-capital')).toBe(false);
  });
});

describe('#927 Bureaucracy guidance', () => {
  it('recommends researching Separation of Powers once its prerequisite is done', () => {
    const state = makeState({
      cityCount: 12, era: 6,
      completed: [...completedTechsForEra(6).filter(id => id !== 'separation-of-powers'), 'constitutional-law'],
    });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Empire overextension');
    expect(rec?.kind).toBe('research-bureaucracy');
    expect(rec?.availability).toBe('research-first');
  });

  it('NEGATIVE: does not recommend Bureaucracy before its prerequisite Constitutional Law is done', () => {
    const state = makeState({ cityCount: 12, era: 6, completed: ['tribal-council', 'code-of-laws', 'magistracy'] });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Empire overextension');
    expect(rec?.kind).not.toBe('research-bureaucracy');
  });

  it('stops recommending Bureaucracy once researched', () => {
    const state = makeState({
      cityCount: 12, era: 6,
      completed: [...completedTechsForEra(6), 'constitutional-law', 'separation-of-powers'],
    });
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.some(rec => rec.kind === 'research-bureaucracy')).toBe(false);
  });
});

describe('#927 Railway Administration guidance', () => {
  const RAIL_PREREQS = ['military-logistics', 'precision-casting', 'fortification-engineering'];

  function connectedState(completed: string[]): GameState {
    const state = makeState({ cityPosition: { q: 10, r: 0 }, capitalPosition: { q: 0, r: 0 }, era: 7, completed });
    for (let q = 1; q < 10; q++) {
      owned(state, 'map').tiles[`${q},0`] = {
        coord: { q, r: 0 }, terrain: 'plains', elevation: 'lowland', resource: null,
        improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: true,
      };
    }
    return state;
  }

  it('recommends researching Railway Expansion once the road connection is already active and its prerequisites are done', () => {
    const state = connectedState(RAIL_PREREQS);
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Distance from capital');
    expect(rec?.kind).toBe('research-railway-administration');
    expect(rec?.availability).toBe('research-first');
  });

  it('NEGATIVE: does not recommend Railway Administration before Road & Post Network is itself active', () => {
    // Not actually connected (no road tiles) even though every tech is done.
    const state = makeState({
      cityPosition: { q: 10, r: 0 }, capitalPosition: { q: 0, r: 0 }, era: 7,
      completed: [...RAIL_PREREQS, 'road-building', 'tactics'],
    });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Distance from capital');
    expect(rec?.kind).not.toBe('research-railway-administration');
  });

  it('stops recommending Railway Administration once researched', () => {
    const state = connectedState([...RAIL_PREREQS, 'railway-expansion']);
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.some(rec => rec.kind === 'research-railway-administration')).toBe(false);
  });
});

describe('#927 Federal Autonomy guidance', () => {
  const FEDERALISM_PREREQS = ['universal-suffrage', 'propaganda-campaigns'];

  it('recommends researching Decolonization once Bureaucracy is already researched', () => {
    const state = makeState({
      cityCount: 12, era: 10,
      completed: ['separation-of-powers', ...FEDERALISM_PREREQS],
    });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Empire overextension');
    expect(rec?.kind).toBe('research-federalism');
    expect(rec?.availability).toBe('research-first');
  });

  it('NEGATIVE: recommends Bureaucracy first, not Federal Autonomy, before Bureaucracy is researched', () => {
    const state = makeState({
      cityCount: 12, era: 10,
      completed: ['constitutional-law', ...FEDERALISM_PREREQS],
    });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Empire overextension');
    expect(rec?.kind).toBe('research-bureaucracy');
  });

  it('recommends enabling Federal Autonomy once researched, not yet enabled, with real relief available', () => {
    const state = makeState({
      cityCount: 12, era: 10,
      completed: ['separation-of-powers', ...FEDERALISM_PREREQS, 'decolonization'],
    });
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Empire overextension');
    expect(rec?.kind).toBe('enable-federalism');
    expect(rec?.availability).toBe('now');
  });

  it('NEGATIVE: stops recommending enable-federalism once already enabled', () => {
    const state = makeState({
      cityCount: 12, era: 10,
      completed: ['separation-of-powers', ...FEDERALISM_PREREQS, 'decolonization'],
    });
    owned(state.civilizations, 'player').federalismEnabled = true;
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.some(rec => rec.kind === 'enable-federalism')).toBe(false);
  });

  it('NEGATIVE: does not recommend enable-federalism while the post-toggle lock is active', () => {
    const state = makeState({
      cityCount: 12, era: 10,
      completed: ['separation-of-powers', ...FEDERALISM_PREREQS, 'decolonization'],
    });
    owned(state.civilizations, 'player').federalismEnabled = false;
    owned(state.civilizations, 'player').federalismChangedTurn = state.turn; // just toggled -> locked
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.some(rec => rec.kind === 'enable-federalism')).toBe(false);
  });
});

describe('#987 governance policy guidance', () => {
  it('recommends repealing an active angering policy that is contributing pressure', () => {
    const state = makeState({});
    owned(state.civilizations, 'player').governancePolicies = { 'conscription-levy': true };
    const rec = getUnrestRecommendations('city-1', state).find(r => r.rowLabel === 'Conscription Levy');
    expect(rec?.kind).toBe('repeal-governance-policy');
    expect(rec?.availability).toBe('now');
    expect(rec?.params?.policyId).toBe('conscription-levy');
  });

  it('NEGATIVE: never recommends repealing the relief policy (its row is negative, not a pressure source)', () => {
    const state = makeState({});
    owned(state.civilizations, 'player').governancePolicies = { 'local-autonomy-writ': true };
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.some(rec => rec.kind === 'repeal-governance-policy')).toBe(false);
  });

  it('NEGATIVE: no governance recommendation appears when no policy is active', () => {
    const state = makeState({});
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.some(rec => rec.kind === 'repeal-governance-policy')).toBe(false);
  });
});

describe('#928 governor guidance', () => {
  it('recommends assigning a governor to a meaningfully pressured, ungoverned city with free capacity', () => {
    const state = makeState({ atWarCount: 3 }); // war weariness pressure 24 >= 20
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.some(rec => rec.kind === 'assign-governor')).toBe(true);
  });

  it('NEGATIVE: does not recommend a governor for a calm city', () => {
    const state = makeState({});
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.some(rec => rec.kind === 'assign-governor')).toBe(false);
  });

  it('NEGATIVE: does not recommend a governor for an already-governed city', () => {
    const state = makeState({ atWarCount: 3 });
    owned(state.civilizations, 'player').governorAssignments = { 'city-1': true };
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.some(rec => rec.kind === 'assign-governor')).toBe(false);
  });

  it('NEGATIVE: does not recommend a governor while the city is locked', () => {
    const state = makeState({ atWarCount: 3 });
    owned(state.civilizations, 'player').governorAssignmentChangedTurn = { 'city-1': state.turn };
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.some(rec => rec.kind === 'assign-governor')).toBe(false);
  });

  it('ignores non-finite conquestTurn without emitting NaN turnsLeft', () => {
    const state = makeState({ conquestTurn: Number.NaN });
    const recs = getUnrestRecommendations('city-1', state);
    expect(recs.some(rec => rec.kind === 'await-conquest-settle')).toBe(false);
  });

  it('returns empty recommendations and null top lever when the city owner is eliminated', () => {
    const state = makeState({ atWarCount: 3 });
    owned(state.civilizations, 'player').isEliminated = true;
    expect(getUnrestRecommendations('city-1', state)).toEqual([]);
    expect(getTopUnrestLever('city-1', state)).toBeNull();
  });
});
