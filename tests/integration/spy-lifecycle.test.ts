import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
// tests/integration/spy-lifecycle.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import {
  createEspionageCivState,
  createSpyFromUnit,
} from '@/systems/espionage-system';
import { removeUnits } from '@/domain/units/unit-removal.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { processCity } from '@/domain/cities/city.turn';
import { getTrainableUnitsForCiv } from '@/domain/cities/availability.queries';
import { createProductionCostContext } from '@/domain/production/production-cost.queries';
import { processTurn } from '@/engine/turn/turn-manager';
import { owned } from '../helpers/owned-state';
import { completeCivs } from '../helpers/complete-civs';

function makeBaseState(): WorkingState {
  return completeCivs({
    turn: 5,
    era: 1,
    currentPlayer: 'player',
    gameOver: false,
    winner: null,
    map: {
      width: 4,
      height: 4,
      tiles: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: 'player',
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        },
      },
      wrapsHorizontally: false,
      rivers: [],
    },
    units: {},
    cities: {
      'city-player': {
        id: 'city-player',
        name: 'Capital',
        owner: 'player',
        position: { q: 0, r: 0 },
        population: 3,
        food: 0,
        foodNeeded: 10,
        buildings: [],
        productionQueue: ['spy_scout'],
        productionProgress: 999,
        ownedTiles: [{ q: 0, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
    },
    civilizations: {
      player: {
        id: 'player',
        name: 'Player',
        color: '#4a90d9',
        isHuman: true,
        civType: 'egypt',
        cities: ['city-player'],
        units: [],
        techState: {
          completed: ['espionage-scouting'],
          currentResearch: null,
          researchProgress: 0,
          researchQueue: [],
          trackPriorities: {} as any,
        },
        gold: 100,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: {
          relationships: {},
          treaties: [],
          events: [],
          atWarWith: [],
          treacheryScore: 0,
          vassalage: {
            overlord: null,
            vassals: [],
            protectionScore: 100,
            protectionTimers: [],
            peakCities: 1,
            peakMilitary: 0,
          },
        },
      },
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
    },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    espionage: {
      player: { ...createEspionageCivState(), maxSpies: 2 },
    },
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
  } as unknown as WorkingState);
}

describe('spy lifecycle integration', () => {
  beforeEach(() => {
  });

  it('trains spy_scout and creates matching Spy record with same id', () => {
    const state = makeBaseState();
    const bus = new EventBus();
    const newState = processTurn(state, bus);

    const units = Object.values(newState.units).filter(u => u.type === 'spy_scout');
    expect(units).toHaveLength(1);

    const spies = Object.values(fixtureValue(newState.espionage!['player']).spies);
    expect(spies).toHaveLength(1);
    expect(fixtureValue(spies[0]).id).toBe(fixtureValue(units[0]).id);
  });

  it('trains spy_intelligence_officer and creates matching Spy record with same id', () => {
    const state = makeBaseState();
    owned(state.cities, 'city-player').productionQueue = ['spy_intelligence_officer'];
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['covert-operations'];
    const bus = new EventBus();
    const newState = processTurn(state, bus);

    const units = Object.values(newState.units).filter(u => u.type === 'spy_intelligence_officer');
    expect(units).toHaveLength(1);

    const spies = Object.values(fixtureValue(newState.espionage!['player']).spies);
    expect(spies).toHaveLength(1);
    expect(fixtureValue(spies[0]).id).toBe(fixtureValue(units[0]).id);
  });

  it('trains spy_station_chief and creates matching Spy record with same id', () => {
    const state = makeBaseState();
    owned(state.cities, 'city-player').productionQueue = ['spy_station_chief'];
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['counterintelligence'];
    const bus = new EventBus();
    const newState = processTurn(state, bus);

    const units = Object.values(newState.units).filter(u => u.type === 'spy_station_chief');
    expect(units).toHaveLength(1);
    const spies = Object.values(fixtureValue(newState.espionage!['player']).spies);
    expect(spies).toHaveLength(1);
    expect(fixtureValue(spies[0]).id).toBe(fixtureValue(units[0]).id);
  });

  it('new Spy record has status idle and owner player', () => {
    const state = makeBaseState();
    const bus = new EventBus();
    const newState = processTurn(state, bus);

    const spy = Object.values(fixtureValue(newState.espionage!['player']).spies)[0];
    expect(fixtureValue(spy).status).toBe('idle');
    expect(fixtureValue(spy).owner).toBe('player');
    expect(fixtureValue(spy).unitType).toBe('spy_scout');
  });

  it('emits espionage:spy-recruited on spy unit completion', () => {
    const state = makeBaseState();
    const bus = new EventBus();
    const events: any[] = [];
    bus.on('espionage:spy-recruited', (data) => events.push(data));

    processTurn(state, bus);

    expect(events).toHaveLength(1);
    expect(events[0].civId).toBe('player');
    expect(events[0].spy).toBeDefined();
    expect(events[0].spy.unitType).toBe('spy_scout');
  });

  it('obsolete spy_scout silently dequeues without producing when espionage-informants researched', () => {
    const city = {
      id: 'c1',
      name: 'Test',
      owner: 'player',
      position: { q: 0, r: 0 },
      population: 3,
      food: 0,
      foodNeeded: 10,
      buildings: [],
      productionQueue: ['spy_scout'],
      productionProgress: 999,
      ownedTiles: [],
      workedTiles: [],
      focus: 'balanced',
      maturity: 'outpost',
      grid: [[null]],
      gridSize: 3,
      unrestLevel: 0,
      unrestTurns: 0,
      spyUnrestBonus: 0,
    } as any;

    const completedTechs = ['espionage-scouting', 'espionage-informants'];
    const result = processCity(
      city,
      { width: 4, height: 4, tiles: {}, wrapsHorizontally: false, rivers: [] } as any,
      2,
      10,
      createProductionCostContext({ completedTechs: completedTechs }),
    );

    expect(result.completedUnit).toBeNull();
    expect(result.city.productionQueue).toHaveLength(0);
  });

  it('processCity for Rome retains war_hound in queue when lookouts researched', () => {
    const city = {
      id: 'c1',
      name: 'Rome',
      owner: 'player',
      position: { q: 0, r: 0 },
      population: 3,
      food: 0,
      foodNeeded: 10,
      buildings: [],
      productionQueue: ['war_hound'],
      productionProgress: 0,
      ownedTiles: [],
      workedTiles: [],
      focus: 'balanced',
      maturity: 'outpost',
      grid: [[null]],
      gridSize: 3,
      unrestLevel: 0,
      unrestTurns: 0,
      spyUnrestBonus: 0,
    } as any;

    const result = processCity(
      city,
      { width: 4, height: 4, tiles: {}, wrapsHorizontally: false, rivers: [] } as any,
      0,
      0,
      createProductionCostContext({ completedTechs: ['lookouts'] }),
      'rome',
    );
    expect(result.city.productionQueue).toContain('war_hound');
  });

  it('processCity for non-Rome civ drops war_hound from queue (not trainable)', () => {
    const city = {
      id: 'c1',
      name: 'Athens',
      owner: 'player',
      position: { q: 0, r: 0 },
      population: 3,
      food: 0,
      foodNeeded: 10,
      buildings: [],
      productionQueue: ['war_hound'],
      productionProgress: 0,
      ownedTiles: [],
      workedTiles: [],
      focus: 'balanced',
      maturity: 'outpost',
      grid: [[null]],
      gridSize: 3,
      unrestLevel: 0,
      unrestTurns: 0,
      spyUnrestBonus: 0,
    } as any;

    const result = processCity(
      city,
      { width: 4, height: 4, tiles: {}, wrapsHorizontally: false, rivers: [] } as any,
      0,
      0,
      createProductionCostContext({ completedTechs: ['lookouts'] }),
      'greece',
    );
    expect(result.city.productionQueue).not.toContain('war_hound');
  });

  it('removing a dead spy unit ends its Spy record', () => {
    const state = makeBaseState();
    const spyUnit = createUnit('spy_scout', 'player', { q: 0, r: 0 }, state.idCounters);
    state.units = { ...state.units, [spyUnit.id]: spyUnit };
    const player = fixtureValue(state.civilizations.player);
    state.civilizations = { ...state.civilizations, player: { ...player, units: [...player.units, spyUnit.id] } };
    const { state: espWithSpy } = createSpyFromUnit(
      { ...createEspionageCivState(), maxSpies: 1 }, spyUnit.id, 'player', 'spy_scout', 'seed-cleanup-test',
    );
    state.espionage = { ...state.espionage, player: espWithSpy };
    expect(fixtureValue(state.espionage.player).spies[spyUnit.id]).toBeDefined();

    const { state: cleaned } = removeUnits(state, [spyUnit.id], { reason: 'destroyed' });

    expect(fixtureValue(fixtureValue(cleaned.espionage).player).spies).toEqual({});
  });

  it('only the researching civ gets Intelligence Officer access — hot-seat parity', () => {
    const state = makeBaseState();
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['covert-operations'];
    state.civilizations['ai-1'] = {
      ...fixtureValue(state.civilizations.player),
      id: 'ai-1', name: 'AI', cities: ['city-ai'],
      techState: { ...fixtureValue(state.civilizations.player).techState, completed: [] },
    };
    state.cities['city-ai'] = { ...fixtureValue(state.cities['city-player']), id: 'city-ai', owner: 'ai-1', productionQueue: [] };
    state.espionage!['ai-1'] = { ...createEspionageCivState(), maxSpies: 2 };

    const playerTrainable = getTrainableUnitsForCiv(fixtureValue(state.civilizations.player).techState.completed);
    const aiTrainable = getTrainableUnitsForCiv(fixtureValue(state.civilizations['ai-1']).techState.completed);

    expect(playerTrainable.some(u => u.type === 'spy_intelligence_officer')).toBe(true);
    expect(aiTrainable.some(u => u.type === 'spy_intelligence_officer')).toBe(false);
  });

  it('only the researching civ gets Station Chief access — hot-seat parity', () => {
    const state = makeBaseState();
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['counterintelligence'];
    state.civilizations['ai-1'] = {
      ...fixtureValue(state.civilizations.player),
      id: 'ai-1', name: 'AI', cities: ['city-ai'],
      techState: { ...fixtureValue(state.civilizations.player).techState, completed: [] },
    };
    state.cities['city-ai'] = { ...fixtureValue(state.cities['city-player']), id: 'city-ai', owner: 'ai-1', productionQueue: [] };
    state.espionage!['ai-1'] = { ...createEspionageCivState(), maxSpies: 2 };

    const playerTrainable = getTrainableUnitsForCiv(fixtureValue(state.civilizations.player).techState.completed);
    const aiTrainable = getTrainableUnitsForCiv(fixtureValue(state.civilizations['ai-1']).techState.completed);

    expect(playerTrainable.some(u => u.type === 'spy_station_chief')).toBe(true);
    expect(aiTrainable.some(u => u.type === 'spy_station_chief')).toBe(false);
  });
});
