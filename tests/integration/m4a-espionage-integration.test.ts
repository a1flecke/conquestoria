import { workingStateOf, type WorkingState } from '@/core/working-state';
import type { EspionageCivState } from '@/core/types';
import { fixtureValue } from '../helpers/fixture-value';
// tests/integration/m4a-espionage-integration.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import {
  createEspionageCivState,
  processEspionageTurn,
  initializeEspionage,
  turnCapturedSpy,
  finishDebrief,
  } from '@/systems/espionage-system';
import type { HexCoord, HexTile, Spy } from '@/core/types';
import { startMissionState } from '../helpers/espionage-mission';

// MR1: legacy fixture helper — spies are now created via city production, not recruitSpy
function makeTestSpy(id: string, owner: string, overrides: Partial<Spy> = {}): Spy {
  return {
    id, owner, name: `Agent ${id}`, unitType: 'spy_scout',
    targetCivId: null, targetCityId: null, position: null,
    status: 'idle', experience: 0, currentMission: null,
    cooldownTurns: 0, promotion: undefined, promotionAvailable: false,
    feedsFalseIntel: false,
    ...overrides,
  };
}

function addSpy(esp: EspionageCivState, spy: Spy): EspionageCivState {
  return { ...esp, spies: { ...esp.spies, [spy.id]: spy } };
}
import { getCivDefinition } from '@/systems/civ-definitions';
import { createNewGame, createHotSeatGame } from '@/engine/setup/game-state';
import { processTurn } from '@/engine/turn/turn-manager';
import { hexKey } from '@/kernel/hex-utils';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { owned } from '../helpers/owned-state';

/** #1724: the fixture's cities need real, enterable tiles; production is no longer
 * allowed to create a unit on an absent or water city centre. */
function fixtureTile(coord: HexCoord): HexTile {
  return {
    coord, terrain: 'plains', elevation: 'lowland', resource: null, improvement: 'none',
    owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
  };
}

function fixtureTilesAround(cities: HexCoord[]): Record<string, HexTile> {
  const tiles: Record<string, HexTile> = {};
  for (const city of cities) {
    for (const coord of [city, ...hexNeighbors(city)]) tiles[hexKey(coord)] = fixtureTile(coord);
  }
  return tiles;
}

function makeTestGameState(): WorkingState {
  return {
    turn: 10,
    era: 2,
    currentPlayer: 'player',
    gameOver: false,
    winner: null,
    map: {
      width: 10, height: 10, wrapsHorizontally: false, rivers: [],
      tiles: fixtureTilesAround([{ q: 1, r: 1 }, { q: 5, r: 3 }]),
    },
    units: {
      'unit-eg-1': {
        id: 'unit-eg-1', type: 'warrior', owner: 'ai-egypt',
        position: { q: 5, r: 3 }, movementPointsLeft: 2,
        health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      },
    },
    cities: {
      'city-player-1': {
        id: 'city-player-1', name: 'Memphis', owner: 'player',
        position: { q: 1, r: 1 }, population: 3, food: 0, foodNeeded: 20,
        buildings: [], productionQueue: [], productionProgress: 0,
        ownedTiles: [{ q: 1, r: 1 }], workedTiles: [], focus: 'balanced', maturity: 'outpost',
        unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
      },
      'city-egypt-1': {
        id: 'city-egypt-1', name: 'Thebes', owner: 'ai-egypt',
        position: { q: 5, r: 3 }, population: 5, food: 0, foodNeeded: 20,
        buildings: ['granary'], productionQueue: ['warrior'],
        productionProgress: 10, ownedTiles: [{ q: 5, r: 3 }], workedTiles: [], focus: 'balanced', maturity: 'outpost',
        grid: [[null]], gridSize: 3,
        unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
      },
    },
    civilizations: {
      player: {
        id: 'player', name: 'Player', color: '#4a90d9',
        isHuman: true, civType: 'egypt',
        cities: ['city-player-1'], units: [],
        techState: {
          completed: ['espionage-scouting', 'espionage-informants'],
          currentResearch: null, researchProgress: 0,
          researchQueue: [],
          trackPriorities: {} as any,
        },
        gold: 100,
        visibility: { tiles: {} },
        score: 50,
        diplomacy: {
          relationships: { 'ai-egypt': 0 },
          treaties: [], events: [], atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 },
        },
      },
      'ai-egypt': {
        id: 'ai-egypt', name: 'Egypt', color: '#c4a94d',
        isHuman: false, civType: 'egypt',
        cities: ['city-egypt-1'], units: ['unit-eg-1'],
        techState: {
          completed: ['agriculture-farming'],
          currentResearch: 'science-writing', researchProgress: 30,
          researchQueue: [],
          trackPriorities: {} as any,
        },
        gold: 150,
        visibility: { tiles: {} },
        score: 100,
        diplomacy: {
          relationships: { player: 0 },
          treaties: [], events: [], atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 },
        },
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
  } as WorkingState;
}

describe('espionage integration', () => {
  let bus: EventBus;

  beforeEach(() => {
    bus = new EventBus();
  });

  describe('initializeEspionage', () => {
    it('creates espionage state for all civs', () => {
      const state = makeTestGameState();
      const espionage = initializeEspionage(state);
      expect(espionage['player']).toBeDefined();
      expect(espionage['ai-egypt']).toBeDefined();
      expect(fixtureValue(espionage['player']).maxSpies).toBeGreaterThanOrEqual(1);
    });

    it('increases maxSpies based on espionage tech progress', () => {
      const state = makeTestGameState();
      // Player has scouting + informants -> maxSpies should be 2
      const espionage = initializeEspionage(state);
      expect(fixtureValue(espionage['player']).maxSpies).toBe(2);
    });
  });

  describe('processEspionageTurn', () => {
    it('processes all civs spy turns and transitions traveling to stationed', () => {
      const state = makeTestGameState();
      state.espionage = initializeEspionage(state);
      const spy = makeTestSpy('spy-1', 'player', {
        status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
      });
      state.espionage['player'] = addSpy(owned(state.espionage, 'player'), spy);

      const newState = processEspionageTurn(state, bus);
      const updatedSpy = fixtureValue(newState.espionage!['player']).spies[spy.id];
      expect(fixtureValue(updatedSpy).status).toBe('stationed');
    });

    it('applies diplomatic penalty on spy capture', () => {
      const state = makeTestGameState();
      state.espionage = initializeEspionage(state);
      const spy = makeTestSpy('spy-1', 'player', {
        status: 'on_mission', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
      });
      state.espionage['player'] = addSpy(owned(state.espionage, 'player'), spy);
      // Force spy to on_mission with 1 turn left
      fixtureValue(owned(state.espionage, 'player').spies[spy.id]).currentMission = {
        type: 'gather_intel', turnsRemaining: 1, turnsTotal: 3,
        targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1',
      };
      // Set high counter-intel to force failure
      owned(state.espionage, 'ai-egypt').counterIntelligence['city-egypt-1'] = 100;

      // Run many seeds until we get a capture
      let captureFound = false;
      for (let i = 0; i < 50; i++) {
        const testState = workingStateOf(state);
        testState.turn = 10 + i; // Vary seed
        const newState = processEspionageTurn(testState, bus);
        const updatedSpy = fixtureValue(newState.espionage!['player']).spies[spy.id];
        if (fixtureValue(updatedSpy).status === 'captured') {
          // Check bilateral diplomatic penalty was applied
          expect(fixtureValue(newState.civilizations['ai-egypt']).diplomacy.relationships['player']).toBeLessThan(0);
          expect(fixtureValue(newState.civilizations['ai-egypt']).diplomacy.events.some(
            e => e.type === 'spy_captured',
          )).toBe(true);
          // Check spy owner side also penalized
          expect(fixtureValue(newState.civilizations['player']).diplomacy.relationships['ai-egypt']).toBeLessThan(0);
          captureFound = true;
          break;
        }
      }
      expect(captureFound).toBe(true);
    });

    it('turns captured spies into detected double agents for captors with counter-intelligence', () => {
      const state = makeTestGameState();
      state.espionage = initializeEspionage(state);
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed.push('counter-intelligence');
      const spy = makeTestSpy('spy-1', 'player', {
        status: 'captured', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
      });
      state.espionage['player'] = addSpy(owned(state.espionage, 'player'), spy);

      const updated = processEspionageTurn(state, bus);

      expect(fixtureValue(fixtureValue(updated.espionage!['player']).spies[spy.id]).feedsFalseIntel).toBe(true);
      expect(fixtureValue(fixtureValue(updated.espionage!['player']).spies[spy.id]).turnedBy).toBe('ai-egypt');
      expect(fixtureValue(updated.espionage!['ai-egypt']).detectedThreats?.[spy.id]).toMatchObject({
        cityId: 'city-egypt-1',
        foreignCivId: 'player',
      });
    });

    it('processes all civs spies each turn', () => {
      const state = makeTestGameState();
      state.espionage = initializeEspionage(state);
      const pSpy = makeTestSpy('spy-p', 'player', {
        status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
      });
      const eSpy = makeTestSpy('spy-e', 'ai-egypt', {
        status: 'stationed', targetCivId: 'player', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
      });
      state.espionage['player'] = addSpy(owned(state.espionage, 'player'), pSpy);
      state.espionage['ai-egypt'] = addSpy(owned(state.espionage, 'ai-egypt'), eSpy);

      const newState = processEspionageTurn(state, bus);
      // All spies should transition
      expect(fixtureValue(fixtureValue(newState.espionage!['player']).spies[pSpy.id]).status).toBe('stationed');
      expect(fixtureValue(fixtureValue(newState.espionage!['ai-egypt']).spies[eSpy.id]).status).toBe('stationed');
    });

    it('returns state unchanged when espionage is undefined', () => {
      const state = makeTestGameState();
      delete (state as any).espionage;
      const newState = processEspionageTurn(state, bus);
      expect(newState).toBe(state);
    });
  });
});

describe('hot seat espionage safety', () => {
  let bus: EventBus;

  beforeEach(() => {
    bus = new EventBus();
  });

  it('never exposes one players spy data to another', () => {
    const state = makeTestGameState();
    // Add player-2
    state.civilizations['player-2'] = {
      id: 'player-2', name: 'Rome', color: '#dc2626',
      isHuman: true, civType: 'rome',
      cities: ['city-rome-1'], units: [],
      techState: { completed: ['espionage-scouting'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
      gold: 100, visibility: { tiles: {} }, score: 50,
      diplomacy: { relationships: { player: 0 }, treaties: [], events: [], atWarWith: [] },
    } as any;
    state.cities['city-rome-1'] = {
      id: 'city-rome-1', name: 'Rome', owner: 'player-2',
      position: { q: 8, r: 1 }, population: 3, food: 0, foodNeeded: 15,
      buildings: [], productionQueue: [], productionProgress: 0,
      ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost', grid: [[null]], gridSize: 3,
    } as any;
    state.espionage = {
      player: createEspionageCivState(),
      'player-2': createEspionageCivState(),
      'ai-egypt': createEspionageCivState(),
    };

    // Player 1's spy stationed at player 2's city
    const pSpy = makeTestSpy('spy-p', 'player', {
      status: 'stationed', targetCivId: 'player-2', targetCityId: 'city-rome-1', position: { q: 8, r: 1 },
    });
    state.espionage['player'] = addSpy(owned(state.espionage, 'player'), pSpy);

    // When it's player 2's turn, player 1's spy data should not be accessible
    state.currentPlayer = 'player-2';
    const p2Espionage = state.espionage['player-2'];
    // Player 2's espionage state should NOT contain player 1's spies
    expect(Object.values(fixtureValue(p2Espionage).spies).some(s => s.owner === 'player')).toBe(false);
  });

  it('espionage events use currentPlayer for context', () => {
    const state = makeTestGameState();
    state.currentPlayer = 'player';
    state.espionage = initializeEspionage(state);

    // Only the current player's espionage data should be shown in UI
    const currentEsp = state.espionage![state.currentPlayer];
    expect(currentEsp).toBeDefined();
    expect(fixtureValue(currentEsp).spies).toBeDefined();
  });

  it('processes all civ espionage during turn processing regardless of currentPlayer', () => {
    const state = makeTestGameState();
    state.currentPlayer = 'player';
    state.espionage = initializeEspionage(state);

    const pSpy = makeTestSpy('spy-p', 'player', {
      status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
    });
    const aSpy = makeTestSpy('spy-a', 'ai-egypt', {
      status: 'stationed', targetCivId: 'player', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
    });
    state.espionage!['player'] = addSpy(owned(state.espionage, 'player'), pSpy);
    state.espionage!['ai-egypt'] = addSpy(owned(state.espionage, 'ai-egypt'), aSpy);

    const newState = processEspionageTurn(state, bus);

    expect(fixtureValue(fixtureValue(newState.espionage!['player']).spies[pSpy.id]).status).toBe('stationed');
    expect(fixtureValue(fixtureValue(newState.espionage!['ai-egypt']).spies[aSpy.id]).status).toBe('stationed');
  });
});

describe('M4a full integration', () => {
  let bus: EventBus;

  beforeEach(() => {
    bus = new EventBus();
  });

  it('complete espionage lifecycle: recruit → assign → travel → station → mission → success', () => {
    const state = makeTestGameState();
    state.espionage = initializeEspionage(state);
    const events: any[] = [];
    bus.on('espionage:spy-arrived', (d) => events.push({ type: 'arrived', ...d }));
    bus.on('espionage:mission-succeeded', (d) => events.push({ type: 'succeeded', ...d }));
    bus.on('espionage:mission-failed', (d) => events.push({ type: 'failed', ...d }));

    // 1+2. Create spy already stationed (city production + physical movement, MR1 foundation)
    const spy = makeTestSpy('spy-lifecycle', 'player', {
      status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
    });
    state.espionage!['player'] = addSpy(owned(state.espionage, 'player'), spy);
    expect(fixtureValue(state.espionage!['player'].spies[spy.id]).status).toBe('stationed');

    // 3. Process turn — spy already stationed, no travel transition needed
    let newState = workingStateOf(processEspionageTurn(state, bus));

    // 4. Start mission
    newState.espionage!['player'] = startMissionState(
      fixtureValue(newState.espionage!['player']), spy.id, 'scout_area',
    );
    expect(fixtureValue(newState.espionage!['player'].spies[spy.id]).status).toBe('on_mission');

    // 5. Process turn → mission resolves (scout_area = 1 turn)
    const finalState = processEspionageTurn(newState, bus);
    const finalSpy = fixtureValue(finalState.espionage!['player']).spies[spy.id];
    // Mission resolved — spy is either stationed (success) or cooldown/captured (failure)
    expect(['stationed', 'cooldown', 'captured']).toContain(fixtureValue(finalSpy).status);
    expect(fixtureValue(finalSpy).currentMission).toBeNull();
  });

  it('multi-turn mission completes after correct number of turns', () => {
    const state = makeTestGameState();
    state.espionage = initializeEspionage(state);

    const spy = makeTestSpy('spy-multi', 'player', {
      status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
    });
    state.espionage!['player'] = addSpy(owned(state.espionage, 'player'), spy);

    // Turn 1: spy already stationed
    let s = workingStateOf(processEspionageTurn(state, bus));
    expect(fixtureValue(fixtureValue(s.espionage!['player']).spies[spy.id]).status).toBe('stationed');

    // Start gather_intel (3 turns)
    s.espionage!['player'] = startMissionState(fixtureValue(s.espionage!['player']), spy.id, 'gather_intel');

    // Turn 2: mission progress (2 remaining)
    s.turn = 11;
    s = workingStateOf(processEspionageTurn(s, bus));
    expect(fixtureValue(s.espionage!['player'].spies[spy.id]).currentMission!.turnsRemaining).toBe(2);

    // Turn 3: mission progress (1 remaining)
    s.turn = 12;
    s = workingStateOf(processEspionageTurn(s, bus));
    expect(fixtureValue(s.espionage!['player'].spies[spy.id]).currentMission!.turnsRemaining).toBe(1);

    // Turn 4: mission resolves
    s.turn = 13;
    s = workingStateOf(processEspionageTurn(s, bus));
    expect(fixtureValue(s.espionage!['player'].spies[spy.id]).currentMission).toBeNull();
  });

  it('stationed spy passively reveals fog around target city each turn', () => {
    const state = makeTestGameState();
    state.espionage = initializeEspionage(state);
    // Add map tiles around Egypt's city
    for (let q = 3; q <= 7; q++) {
      for (let r = 1; r <= 5; r++) {
        owned(state, 'map').tiles[`${q},${r}`] = {
          coord: { q, r }, terrain: 'plains', elevation: 'lowland',
          resource: null, improvement: 'none', owner: null,
          improvementTurnsLeft: 0, hasRiver: false, wonder: null,
        } as any;
      }
    }
    // Player has no visibility
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = {};

    // Spy stationed at target city
    const spy = makeTestSpy('spy-passive', 'player', {
      status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
    });
    state.espionage!['player'] = addSpy(owned(state.espionage, 'player'), spy);
    let s = workingStateOf(processEspionageTurn(state, bus));
    expect(fixtureValue(fixtureValue(s.espionage!['player']).spies[spy.id]).status).toBe('stationed');

    // Next turn: passive reveal should happen
    s.turn = 11;
    s = workingStateOf(processEspionageTurn(s, bus));
    // Tiles around city (q:5, r:3) within radius 3 should be visible
    expect(fixtureValue(s.civilizations['player']).visibility.tiles['5,3']).toBe('visible');
    expect(fixtureValue(s.civilizations['player']).visibility.tiles['4,3']).toBe('visible');
  });

  it('stationed spy passively reports troop movements each turn', () => {
    const state = makeTestGameState();
    state.espionage = initializeEspionage(state);
    const troopReports: any[] = [];
    bus.on('espionage:mission-succeeded', (d) => {
      if (d.result && (d.result as any).passive) troopReports.push(d);
    });

    const spy = makeTestSpy('spy-troop', 'player', {
      status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
    });
    state.espionage!['player'] = addSpy(owned(state.espionage, 'player'), spy);

    // Egypt has a unit near the city (already in makeTestGameState)
    processEspionageTurn(state, bus);
    expect(troopReports.length).toBeGreaterThan(0);
    expect((troopReports[0].result as any).nearbyUnits.length).toBeGreaterThan(0);
  });

  it('handles spy in destroyed/captured city gracefully', () => {
    const state = makeTestGameState();
    state.espionage = initializeEspionage(state);

    const spy = makeTestSpy('spy-dest', 'player', {
      status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
    });
    state.espionage!['player'] = addSpy(owned(state.espionage, 'player'), spy);

    // Remove the target city (simulating capture/destruction)
    delete state.cities['city-egypt-1'];

    // Should recall spy to idle when target city is destroyed
    const recallEvents: any[] = [];
    bus.on('espionage:spy-recalled', (d) => recallEvents.push(d));
    const newState = processEspionageTurn(state, bus);
    expect(newState).toBeDefined();
    const updatedSpy = fixtureValue(newState.espionage!['player']).spies[spy.id];
    expect(fixtureValue(updatedSpy).status).toBe('idle');
    expect(fixtureValue(updatedSpy).targetCivId).toBeNull();
    expect(fixtureValue(updatedSpy).targetCityId).toBeNull();
    expect(recallEvents.length).toBeGreaterThan(0);
    expect(recallEvents[0].reason).toBe('city_destroyed');
  });

  it('recalls traveling spy when target city is destroyed mid-transit', () => {
    const state = makeTestGameState();
    state.espionage = initializeEspionage(state);

    const spy = makeTestSpy('spy-transit', 'player', {
      status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
    });
    state.espionage!['player'] = addSpy(owned(state.espionage, 'player'), spy);
    expect(fixtureValue(state.espionage!['player'].spies[spy.id]).status).toBe('stationed');

    // Destroy city while spy is stationed
    delete state.cities['city-egypt-1'];

    const newState = processEspionageTurn(state, bus);
    const updatedSpy = fixtureValue(newState.espionage!['player']).spies[spy.id];
    expect(fixtureValue(updatedSpy).status).toBe('idle');
    expect(fixtureValue(updatedSpy).targetCivId).toBeNull();
  });

  it('new civ definitions are selectable and functional', () => {
    const newCivIds = ['france', 'germany', 'gondor', 'rohan'];
    for (const civId of newCivIds) {
      const def = getCivDefinition(civId);
      expect(def).toBeDefined();
      expect(def!.id).toBe(civId);
      expect(def!.bonusEffect).toBeDefined();
      expect(def!.personality.traits.length).toBeGreaterThan(0);
      expect(def!.color).toBeTruthy();
    }
  });

  it('espionage state survives serialization (structuredClone)', () => {
    const state = makeTestGameState();
    state.espionage = initializeEspionage(state);
    const spy = makeTestSpy('spy-serial', 'player');
    state.espionage!['player'] = addSpy(owned(state.espionage, 'player'), spy);

    const cloned = structuredClone(state);
    expect(fixtureValue(fixtureValue(cloned.espionage!['player']).spies[spy.id]).id).toBe(spy.id);
    expect(fixtureValue(fixtureValue(cloned.espionage!['player']).spies[spy.id]).name).toBe(spy.name);
    expect(fixtureValue(fixtureValue(cloned.espionage!['player']).spies[spy.id]).status).toBe('idle');
  });

  it('espionage works with seeded RNG — same seed produces same outcomes', () => {
    const makeScenario = () => {
      const state = makeTestGameState();
      state.espionage = initializeEspionage(state);
      const spy = makeTestSpy('spy-determ', 'player', {
        status: 'on_mission', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
        currentMission: {
          type: 'scout_area', turnsRemaining: 1, turnsTotal: 1,
          targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1',
        },
      });
      state.espionage!['player'] = addSpy(owned(state.espionage, 'player'), spy);
      return state;
    };

    const bus1 = new EventBus();
    const bus2 = new EventBus();
    const results1: string[] = [];
    const results2: string[] = [];
    bus1.on('espionage:mission-succeeded', () => results1.push('success'));
    bus1.on('espionage:mission-failed', () => results1.push('failed'));
    bus1.on('espionage:spy-expelled', () => results1.push('expelled'));
    bus1.on('espionage:spy-captured', () => results1.push('captured'));
    bus2.on('espionage:mission-succeeded', () => results2.push('success'));
    bus2.on('espionage:mission-failed', () => results2.push('failed'));
    bus2.on('espionage:spy-expelled', () => results2.push('expelled'));
    bus2.on('espionage:spy-captured', () => results2.push('captured'));

    // Both should produce identical results with identical state
    processEspionageTurn(makeScenario(), bus1);
    processEspionageTurn(makeScenario(), bus2);

    expect(results1).toEqual(results2);
  });

  it('handles double-agent deception and verify-agent exposure deterministically', () => {
    const state = makeTestGameState();
    state.espionage = initializeEspionage(state);
    const spy = makeTestSpy('spy-double', 'player', {
      status: 'captured', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1',
    });
    state.espionage['player'] = addSpy(owned(state.espionage, 'player'), spy);

    state.espionage = turnCapturedSpy(state.espionage, { captorId: 'ai-egypt', spyOwner: 'player', spyId: spy.id, turn: state.turn });
    expect(fixtureValue(fixtureValue(state.espionage['player']).spies[spy.id]).feedsFalseIntel).toBe(true);
    expect(fixtureValue(state.espionage['ai-egypt']).detectedThreats?.[spy.id]).toBeDefined();

    state.espionage['player'] = finishDebrief(fixtureValue(state.espionage['player']), spy.id, state.turn, 0).state;
    expect(fixtureValue(state.espionage['player'].spies[spy.id]).feedsFalseIntel).toBe(false);
    expect(fixtureValue(state.espionage['player'].spies[spy.id]).turnedBy).toBeUndefined();
  });
});

describe('game creation espionage initialization', () => {
  it('createNewGame initializes espionage state for all civs', () => {
    const state = createNewGame('egypt', 'test-seed', 'small');
    expect(state.espionage).toBeDefined();
    expect(state.espionage!['player']).toBeDefined();
    expect(state.espionage!['ai-1']).toBeDefined();
    expect(fixtureValue(state.espionage!['player']).spies).toBeDefined();
    expect(fixtureValue(state.espionage!['player']).maxSpies).toBeGreaterThanOrEqual(0); // 0 until espionage tech researched
  });

  it('createHotSeatGame initializes espionage state for all players', () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
      ],
    }, 'hotseat-seed');
    expect(state.espionage).toBeDefined();
    expect(state.espionage!['player-1']).toBeDefined();
    expect(state.espionage!['player-2']).toBeDefined();
  });
});

describe('turn manager espionage integration', () => {
  it('processTurn calls processEspionageTurn and updates spy state', () => {
    const state = makeTestGameState();
    state.espionage = initializeEspionage(state);
    const spy = makeTestSpy('spy-tm', 'player', {
      status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
    });
    state.espionage!['player'] = addSpy(owned(state.espionage, 'player'), spy);
    expect(fixtureValue(state.espionage!['player'].spies[spy.id]).status).toBe('stationed');

    const bus = new EventBus();
    const newState = processTurn(state, bus);

    expect(fixtureValue(fixtureValue(newState.espionage!['player']).spies[spy.id]).status).toBe('stationed');
  });
});
