import type { WorkingState } from '@/core/working-state';
import type { City, HexCoord, Unit } from '@/core/types';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

function makeTile(coord: HexCoord, owner: string | null) {
  return {
    coord,
    terrain: 'plains' as const,
    elevation: 'lowland' as const,
    resource: null,
    improvement: 'none' as const,
    owner,
    improvementTurnsLeft: 0,
    hasRiver: false,
    wonder: null,
  };
}

function makeCity(id: string, owner: string, position: HexCoord, overrides: Partial<City> = {}): City {
  return {
    id,
    name: id,
    owner,
    position,
    population: 5,
    food: 0,
    foodNeeded: 20,
    buildings: [],
    productionQueue: [],
    productionProgress: 0,
    ownedTiles: [position],
    workedTiles: [],
    focus: 'balanced',
    maturity: 'outpost',
    unrestLevel: 0,
    unrestTurns: 0,
    spyUnrestBonus: 0,
    ...overrides,
  };
}

function makeUnit(id: string, owner: string, position: HexCoord): Unit {
  return {
    id,
    type: 'warrior',
    owner,
    position,
    movementPointsLeft: 2,
    health: 100,
    experience: 0,
    hasMoved: false,
    hasActed: false,
    isResting: false,
  };
}

export function makeBreakawayFixture({
  turn = 40,
  unrestLevel = 2,
  unrestTurns = 10,
  relationship = 60,
  gold = 250,
  breakawayStartedTurn,
  established = false,
  includeThirdCiv = false,
  reunification,
}: {
  turn?: number;
  unrestLevel?: 0 | 1 | 2;
  unrestTurns?: number;
  relationship?: number;
  gold?: number;
  breakawayStartedTurn?: number;
  established?: boolean;
  includeThirdCiv?: boolean;
  /** The seceding city's will to rejoin (0-100); absent means none yet. */
  reunification?: number;
} = {}): { state: WorkingState; breakawayId: string; cityId: string } {
  const playerId = 'player';
  const breakawayId = 'breakaway-city-border';
  const cityId = 'city-border';
  const capitalId = 'city-capital';
  const outsiderId = 'outsider';
  const outsiderCityId = 'city-outsider';

  const capital = makeCity(capitalId, playerId, { q: 0, r: 0 });
  const city = makeCity(cityId, breakawayStartedTurn === undefined ? playerId : breakawayId, { q: 4, r: 0 }, {
    ownedTiles: [{ q: 4, r: 0 }, { q: 4, r: 1 }],
    unrestLevel,
    unrestTurns,
  });
  const outsiderCity = makeCity(outsiderCityId, outsiderId, { q: 6, r: 0 });

  const playerUnit = makeUnit('unit-player', playerId, { q: 4, r: 1 });
  const playerCapitalUnit = makeUnit('unit-player-capital', playerId, { q: 3, r: 0 });
  const breakawayUnit = makeUnit('unit-breakaway', breakawayId, { q: 4, r: 1 });

  const state: WorkingState = {
    turn,
    era: 4,
    currentPlayer: playerId,
    gameOver: false,
    winner: null,
    map: {
      width: 8,
      height: 8,
      tiles: {
        '0,0': makeTile({ q: 0, r: 0 }, playerId),
        '4,0': makeTile({ q: 4, r: 0 }, city.owner),
        '3,0': makeTile({ q: 3, r: 0 }, playerId),
        '4,1': makeTile({ q: 4, r: 1 }, city.owner),
        ...(includeThirdCiv ? { '6,0': makeTile({ q: 6, r: 0 }, outsiderId) } : {}),
      },
      wrapsHorizontally: false,
      rivers: [],
    },
    units: {
      [playerUnit.id]: playerUnit,
      [playerCapitalUnit.id]: playerCapitalUnit,
      ...(breakawayStartedTurn !== undefined ? { [breakawayUnit.id]: breakawayUnit } : {}),
    },
    cities: {
      [capital.id]: capital,
      [city.id]: city,
      ...(includeThirdCiv ? { [outsiderCity.id]: outsiderCity } : {}),
    },
    civilizations: {
      [playerId]: {
        id: playerId,
        name: 'Player',
        color: '#4a90d9',
        isHuman: true,
        civType: 'egypt',
        cities: [capitalId],
        units: [playerUnit.id, playerCapitalUnit.id],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: createDiplomacyState([playerId, breakawayId], playerId),
      },
      ...(breakawayStartedTurn !== undefined ? {
        [breakawayId]: {
          id: breakawayId,
          name: 'Free Border',
          color: '#c2410c',
          isHuman: false,
          civType: 'generic',
          cities: [cityId],
          units: [breakawayUnit.id],
          techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0,
          visibility: { tiles: {} },
          score: 0,
          diplomacy: createDiplomacyState([playerId, breakawayId], breakawayId),
          breakaway: {
            originOwnerId: playerId,
            originCityId: cityId,
            startedTurn: breakawayStartedTurn,
            establishesOnTurn: breakawayStartedTurn + 50,
            status: established ? 'established' : 'secession',
            ...(reunification !== undefined ? { reunification } : {}),
          },
        },
      } : {}),
      ...(includeThirdCiv ? {
        [outsiderId]: {
          id: outsiderId,
          name: 'Outsider',
          color: '#22c55e',
          isHuman: false,
          civType: 'rome',
          cities: [outsiderCityId],
          units: [],
          techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 500,
          visibility: { tiles: {} },
          score: 0,
          diplomacy: createDiplomacyState([playerId, breakawayId, outsiderId], outsiderId),
        },
      } : {}),
    },
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: {
      mapSize: 'small',
      soundEnabled: false,
      musicEnabled: false,
      musicVolume: 0,
      sfxVolume: 0,
      tutorialEnabled: false,
      advisorsEnabled: {} as any,
      councilTalkLevel: 'normal',
      // #545 MR7: this shared fixture is used by pre-existing strategic-
      // deterrence tests that implicitly assume on-mode behavior -- default
      // to 'on' here rather than in each individual test.
      superweapons: 'on',
    },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
  } as WorkingState;

  ownedDiplomacy(owned(state.civilizations, playerId)).relationships[breakawayId] = relationship;
  if (state.civilizations[breakawayId]) {
    ownedDiplomacy(owned(state.civilizations, breakawayId)).relationships[playerId] = relationship;
  }
  if (includeThirdCiv) {
    ownedDiplomacy(owned(state.civilizations, outsiderId)).relationships[breakawayId] = relationship;
    if (state.civilizations[breakawayId]) {
      ownedDiplomacy(owned(state.civilizations, breakawayId)).relationships[outsiderId] = relationship;
    }
  }

  return { state, breakawayId, cityId };
}
