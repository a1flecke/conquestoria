import { published } from '@/kernel/event-bus';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { generateBalancedMap } from '@/engine/worldgen/balanced-map-generator';
import { processPurposefulBarbarians } from '@/systems/barbarian-system';
import { resolveBarbarianArchetype } from '@/systems/barbarian-archetype';
import { generateContinentMap } from '@/engine/worldgen/continent-map-generator';
import { mapDistance } from '@/kernel/hex-utils';
import { areTaggedLandmassesConnected } from '@/domain/world/landmasses.queries';
import { tagLandmassRegions } from '@/domain/world/landmasses.commands';
import {
  canStartIndependentThreat,
  computeThreatScore,
  deriveActiveIndependentThreatIds,
  empireShare,
  nearestLandmassId,
  recordCombatForCiv,
  processIndependentThreatPressure,
  processLandResurgence,
  reserveIndependentThreatForHumans,
} from '@/systems/threat-pressure-system';
import type { GameMap, GameState, HexTile, Civilization } from '@/core/types';
import { createEmptyOpponentAIState } from '@/domain/civs/empty-opponent-ai-state.catalog';
import { EventBus } from '@/kernel/event-bus';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { getChallengeProfileForCiv } from '@/domain/civs/opponent-challenge.queries';
import { owned, ownedDiplomacy, ownedOpponentAI, ownedPirates } from '../helpers/owned-state';

function makeTestState(overrides: Partial<GameState> = {}): WorkingState {
  const tiles: Draft<Record<string, HexTile>> = {};
  // 10 land tiles tagged continent-0
  for (let q = 0; q < 10; q++) {
    tiles[`${q},0`] = {
      coord: { q, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'none', owner: q < 8 ? 'p1' : null, improvementTurnsLeft: 0,
      hasRiver: false, wonder: null, regionKey: 'continent-0',
    };
  }
  // ocean tile adjacent for nearestLandmassId test
  tiles['0,1'] = {
    coord: { q: 0, r: 1 }, terrain: 'ocean', elevation: 'lowland', resource: null,
    improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
  };

  const p1: Civilization = {
    id: 'p1', name: 'Player 1', color: '#fff', isHuman: true, civType: 'rome',
    cities: ['city-1'], units: [],
    techState: { completed: [], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} as any },
    gold: 0, visibility: { tiles: {} }, score: 0,
    diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 0, protectionTimers: [], peakCities: 1, peakMilitary: 0 } },
    lastCombatTurnByLandmass: {},
  };
  const intendedEra = overrides.era ?? 2;
  owned(p1, 'techState').completed = TECH_TREE
    .filter(tech => tech.era <= intendedEra && tech.countsForEraAdvancement !== false)
    .map(tech => tech.id);

  return {
    turn: 10, era: 2,
    civilizations: { p1 },
    map: { width: 15, height: 5, tiles, wrapsHorizontally: false, rivers: [] },
    units: {},
    cities: { 'city-1': { id: 'city-1', owner: 'p1', position: { q: 0, r: 0 } } as any },
    barbarianCamps: {}, minorCivs: {}, currentPlayer: 'p1',
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    gameOver: false, winner: null,
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false },
    tribalVillages: {}, discoveredWonders: {}, wonderDiscoverers: {},
    embargoes: [], defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    ...overrides,
  } as unknown as WorkingState;
}

describe('landmass tagging', () => {
  it('generateBalancedMap assigns regionKey to all land tiles', () => {
    const { map } = generateBalancedMap(30, 30, 'test-seed', 2);
    const landTiles = Object.values(map.tiles).filter(
      t => t.terrain !== 'ocean' && t.terrain !== 'coast'
    );
    expect(landTiles.length).toBeGreaterThan(0);
    for (const tile of landTiles) {
      expect(tile.regionKey).toMatch(/^(continent|island)-\d+$/);
    }
  });

  it('ocean tiles have no regionKey', () => {
    const { map } = generateBalancedMap(30, 30, 'test-seed-2', 2);
    const oceanTiles = Object.values(map.tiles).filter(t => t.terrain === 'ocean');
    for (const tile of oceanTiles) {
      expect(tile.regionKey).toBeUndefined();
    }
  });
});

describe('tagLandmassRegions', () => {
  function makeTile(q: number, r: number, terrain: string): Draft<HexTile> {
    return {
      coord: { q, r }, terrain: terrain as any, elevation: 'lowland', resource: null,
      improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
  }

  it('assigns continent-0 to the largest connected land component (≥9 tiles)', () => {
    const tiles: Draft<Record<string, HexTile>> = {};
    // 10-tile connected component (large enough for continent threshold=9)
    [[0,0],[1,0],[2,0],[3,0],[4,0],[0,1],[1,1],[2,1],[3,1],[4,1]].forEach(([q,r]) => {
      tiles[`${q},${r}`] = makeTile(fixtureValue(q), fixtureValue(r), 'grassland');
    });
    // 2-tile isolated component (island)
    [[8,8],[8,9]].forEach(([q,r]) => { tiles[`${q},${r}`] = makeTile(fixtureValue(q), fixtureValue(r), 'plains'); });
    const map: Draft<GameMap> = { width: 15, height: 15, tiles, wrapsHorizontally: false, rivers: [] };

    const tagged = tagLandmassRegions(map);
    expect(fixtureValue(tagged['0,0']).regionKey).toBe('continent-0');
    expect(fixtureValue(tagged['4,1']).regionKey).toBe('continent-0');
  });

  it('labels components under 9 tiles as island-N', () => {
    const tiles: Draft<Record<string, HexTile>> = {};
    // 10-tile large component
    [[0,0],[1,0],[2,0],[3,0],[4,0],[0,1],[1,1],[2,1],[3,1],[4,1]].forEach(([q,r]) => {
      tiles[`${q},${r}`] = makeTile(fixtureValue(q), fixtureValue(r), 'grassland');
    });
    // 2-tile isolated component
    [[8,8],[8,9]].forEach(([q,r]) => { tiles[`${q},${r}`] = makeTile(fixtureValue(q), fixtureValue(r), 'plains'); });
    const map: Draft<GameMap> = { width: 15, height: 15, tiles, wrapsHorizontally: false, rivers: [] };

    const tagged = tagLandmassRegions(map);
    expect(fixtureValue(tagged['8,8']).regionKey).toMatch(/^island-\d+$/);
  });

  it('leaves ocean tiles without regionKey', () => {
    const tiles: Draft<Record<string, HexTile>> = {};
    tiles['0,0'] = makeTile(0, 0, 'grassland');
    tiles['1,0'] = makeTile(1, 0, 'ocean');
    const map: Draft<GameMap> = { width: 5, height: 5, tiles, wrapsHorizontally: false, rivers: [] };

    const tagged = tagLandmassRegions(map);
    expect(fixtureValue(tagged['1,0']).regionKey).toBeUndefined();
  });

  it('tags land joined only by the horizontal seam as one landmass on a wrapping map', () => {
    const tiles: Draft<Record<string, HexTile>> = {};
    for (let r = 0; r < 3; r++) {
      for (let q = 0; q < 10; q++) {
        tiles[`${q},${r}`] = makeTile(q, r, q >= 4 && q <= 5 ? 'ocean' : 'grassland');
      }
    }
    const flat: Draft<GameMap> = { width: 10, height: 3, tiles, wrapsHorizontally: false, rivers: [] };
    const wrapping: Draft<GameMap> = { ...flat, wrapsHorizontally: true };

    const wrapped = tagLandmassRegions(wrapping);
    expect(fixtureValue(wrapped['0,1']).regionKey).toBe(fixtureValue(wrapped['9,1']).regionKey);
    expect(fixtureValue(wrapped['0,1']).regionKey).toBe(fixtureValue(wrapped['3,1']).regionKey);
    const unwrapped = tagLandmassRegions(flat);
    expect(fixtureValue(unwrapped['0,1']).regionKey).not.toBe(fixtureValue(unwrapped['9,1']).regionKey);
  });

  it('joins separately tagged land only when the horizontal seam connects it', () => {
    const tiles: Draft<Record<string, HexTile>> = {
      '0,0': { ...makeTile(0, 0, 'grassland'), regionKey: 'island-0' },
      '2,0': { ...makeTile(2, 0, 'grassland'), regionKey: 'island-1' },
    };
    const nonWrappingMap: Draft<GameMap> = { width: 3, height: 1, tiles, wrapsHorizontally: false, rivers: [] };
    const wrappingMap: Draft<GameMap> = { ...nonWrappingMap, wrapsHorizontally: true };

    expect(areTaggedLandmassesConnected(nonWrappingMap, { q: 0, r: 0 }, { q: 2, r: 0 })).toBe(false);
    expect(areTaggedLandmassesConnected(wrappingMap, { q: 0, r: 0 }, { q: 2, r: 0 })).toBe(true);
  });

  it('examines only seam tiles when connecting wrapped landmass tags', () => {
    const tiles: Draft<Record<string, HexTile>> = {
      '0,0': { ...makeTile(0, 0, 'grassland'), regionKey: 'island-0' },
      '2,0': { ...makeTile(2, 0, 'grassland'), regionKey: 'island-1' },
    };
    let enumeratedEveryTile = false;
    const seamOnlyTiles = new Proxy(tiles, {
      ownKeys(target) {
        enumeratedEveryTile = true;
        return Reflect.ownKeys(target);
      },
    });
    const map: Draft<GameMap> = { width: 3, height: 1, tiles: seamOnlyTiles, wrapsHorizontally: true, rivers: [] };

    expect(areTaggedLandmassesConnected(map, { q: 0, r: 0 }, { q: 2, r: 0 })).toBe(true);
    expect(enumeratedEveryTile).toBe(false);
  });
});

describe('processLandResurgence', () => {
  function makeResurgenceState(): WorkingState {
    const state = makeTestState({ era: 2, turn: 30 });
    // Player idle for 15 turns (score ≥ 2.5)
    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = { 'continent-0': 15 };
    // 8 of 10 tiles owned = 80% dominance
    return state;
  }

  it('spawns a resurgent camp when score ≥ 2.5 and cooldown passed', () => {
    const state = makeResurgenceState();
    const bus = { emit: () => {} } as any;
    const updated = published(bus, processLandResurgence(state, 'p1', 'continent-0'));
    const resurgentCamps = Object.values(updated.barbarianCamps).filter(c => c.resurgent);
    expect(resurgentCamps.length).toBeGreaterThan(0);
  });

  it('does not spawn when score < 2.5', () => {
    const state = makeTestState({ era: 1, turn: 5 });
    // Low score: era 1, idle 0 turns, low ownership
    Object.values(owned(state, 'map').tiles).forEach(t => { if (t.owner === 'p1') t.owner = null; });
    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = { 'continent-0': 5 };
    const bus = { emit: () => {} } as any;
    const updated = published(bus, processLandResurgence(state, 'p1', 'continent-0'));
    const resurgentCamps = Object.values(updated.barbarianCamps).filter(c => c.resurgent);
    expect(resurgentCamps.length).toBe(0);
  });

  it('does not spawn when cooldown is active', () => {
    const state = makeResurgenceState();
    state.resurgentCampCooldownByCivLandmass = { 'p1:continent-0': 35 }; // cooldown until turn 35
    const bus = { emit: () => {} } as any;
    const updated = published(bus, processLandResurgence(state, 'p1', 'continent-0'));
    const resurgentCamps = Object.values(updated.barbarianCamps).filter(c => c.resurgent);
    expect(resurgentCamps.length).toBe(0);
  });

  it('camp strength scales with era', () => {
    const state = makeResurgenceState();
    const bus = { emit: () => {} } as any;
    const updated = published(bus, processLandResurgence(state, 'p1', 'continent-0'));
    const camp = Object.values(updated.barbarianCamps).find(c => c.resurgent);
    expect(camp?.strength).toBeGreaterThanOrEqual(6); // era-2 minimum
    expect(camp?.strength).toBeLessThanOrEqual(10);   // era-2 maximum
  });

  it('never lands a camp on a tile a live unit already occupies (regression)', () => {
    // A long-horizon campaign run hit assertNoIllegalBlockingOccupancy because this
    // candidate filter checked terrain/distance-from-city/distance-from-camp but never
    // consulted live unit occupancy -- so a resurgent camp could spawn directly under an
    // existing unit (any owner), which the invariant then flags for that unit's own owner.
    const state = makeResurgenceState();
    // Occupy every tile that would otherwise be a legal candidate (>=4 from the city at
    // q=0,r=0 on this single-row test map -- q=4..9).
    for (let q = 4; q <= 9; q++) {
      const unitId = `occupier-${q}`;
      state.units[unitId] = {
        id: unitId, type: 'warrior', owner: 'barbarian', position: { q, r: 0 },
        health: 100, movementPointsLeft: 0, hasMoved: true, hasActed: true,
      } as any;
    }
    const bus = { emit: () => {} } as any;

    const updated = published(bus, processLandResurgence(state, 'p1', 'continent-0'));

    const resurgentCamps = Object.values(updated.barbarianCamps).filter(c => c.resurgent);
    expect(resurgentCamps.length).toBe(0);
  });

  it('does not consume IDs, cooldown, or events when a governed resurgence is denied', () => {
    const state = makeResurgenceState();
    const beforeCounters = structuredClone(state.idCounters);
    const events: string[] = [];
    const bus = { emit: (event: string) => events.push(event) } as any;

    const updated = published(bus, processLandResurgence(state, 'p1', 'continent-0', {
      spawnPolicy: {
        canStart: (_candidateState, candidate) => {
          expect(candidate.threatId).toBe(`barbarian:camp-${state.idCounters.nextCampId}`);
          expect(candidate.affectedHumanIds).toContain('p1');
          return false;
        },
      },
    }));

    expect(updated).toBe(state);
    expect(state.idCounters).toEqual(beforeCounters);
    expect(state.resurgentCampCooldownByCivLandmass).toBeUndefined();
    expect(events).toEqual([]);
  });
});

describe('computeThreatScore — multiple landmasses', () => {
  it('multi-landmass: evaluates each landmass independently', () => {
    const state = makeTestState({ era: 2, turn: 30 });
    // Add continent-1 tiles
    for (let q = 20; q < 30; q++) {
      owned(state, 'map').tiles[`${q},0`] = {
        coord: { q, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null,
        improvement: 'none', owner: 'p1', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
        regionKey: 'continent-1',
      };
    }
    // Add city on continent-1
    state.cities['city-2'] = { id: 'city-2', owner: 'p1', position: { q: 20, r: 0 } } as any;
    owned(state.civilizations, 'p1').cities.push('city-2');
    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = { 'continent-0': 15, 'continent-1': 15 };

    const score0 = computeThreatScore(state, 'p1', 'continent-0');
    const score1 = computeThreatScore(state, 'p1', 'continent-1');
    expect(score0).toBeGreaterThan(2.5);
    expect(score1).toBeGreaterThan(2.5);
  });
});

describe('independent threat pressure governor', () => {
  function makeHuman(id: string, cityId: string, _position: { q: number; r: number }): Civilization {
    return {
      ...structuredClone(fixtureValue(makeTestState().civilizations.p1)),
      id,
      name: id,
      cities: [cityId],
      units: [],
      isHuman: true,
      isEliminated: false,
      visibility: { tiles: {} },
    };
  }

  function makePressureState(challenge: 'explorer' | 'standard' | 'veteran' = 'standard'): WorkingState {
    const state = makeTestState({
      opponentChallenge: challenge,
      opponentAI: createEmptyOpponentAIState(),
    });
    state.civilizations = {
      'player-3': makeHuman('player-3', 'city-3', { q: 8, r: 0 }),
      'player-1': makeHuman('player-1', 'city-1', { q: 0, r: 0 }),
      'player-2': makeHuman('player-2', 'city-2', { q: 4, r: 0 }),
    };
    state.cities = {
      'city-1': { id: 'city-1', owner: 'player-1', position: { q: 0, r: 0 } } as any,
      'city-2': { id: 'city-2', owner: 'player-2', position: { q: 4, r: 0 } } as any,
      'city-3': { id: 'city-3', owner: 'player-3', position: { q: 8, r: 0 } } as any,
    };
    state.currentPlayer = 'player-3';
    return state;
  }

  function addPirateThreat(state: WorkingState, factionId: string, targetCivId: string): void {
    state.pirates = {
      version: 1,
      factions: {
        ...(state.pirates?.factions ?? {}),
        [factionId]: {
          id: factionId,
          name: factionId,
          spawnedRound: state.turn,
          behavior: 'raiding',
          maritimeStage: 1,
          notoriety: 0,
          shipIds: [],
          headquarters: {
            kind: 'coastal-enclave',
            position: { q: 2, r: 0 },
            integrity: 100,
            maxIntegrity: 100,
          },
          tributeByCiv: {},
          demandByCiv: {},
          contract: null,
          intent: { kind: 'raid', targetCivId, plannedRound: state.turn },
          transitionGuards: { emittedEventKeys: [] },
        },
      },
      history: [],
      pressure: { value: 0, suppression: [] },
      intelByCiv: {},
      nextSpawnCheckTurn: 0,
      activatedTurn: 0,
      activationWarningDeliveredByCiv: {},
    } as GameState['pirates'];
  }

  it('reconciles every living human once in stable civilization ID order regardless of current player', () => {
    const state = makePressureState();
    owned(state.civilizations, 'player-2').isEliminated = true;

    const result = processIndependentThreatPressure(state, new EventBus());

    expect(Object.keys(result.opponentAI!.pressureByCiv))
      .toEqual(['player-1', 'player-3']);
    expect(state.opponentAI!.pressureByCiv).toEqual({});
  });

  it.each([
    ['explorer', 1],
    ['standard', 2],
    ['veteran', 3],
  ] as const)('%s caps new independent threats at %i per human', (challenge, cap) => {
    const state = makePressureState(challenge);
    ownedOpponentAI(state).pressureByCiv['player-1'] = {
      activeIndependentThreatIds: Array.from({ length: cap }, (_, index) => `barbarian:camp-${index}`),
      recoveryUntilTurn: 0,
      lastResolvedThreatTurn: null,
      lastWarningTurnByKey: {},
      lastStrategicAudioTurn: null,
    };
    for (let index = 0; index < cap; index++) {
      state.barbarianCamps[`camp-${index}`] = {
        id: `camp-${index}`,
        position: { q: index + 1, r: 0 },
        strength: 5,
        spawnCooldown: 2,
      };
    }

    expect(canStartIndependentThreat(state, 'player-1', 'barbarian:camp-new'))
      .toMatchObject({ allowed: false, reason: 'pressure-cap', activeCount: cap, cap });
  });

  it('keeps shared threat identity per human without sharing their pressure budgets', () => {
    const state = makePressureState('explorer');
    addPirateThreat(state, 'pirate-7', 'player-1');
    fixtureValue(ownedPirates(state).factions['pirate-7']).contract = {
      employerId: 'player-3',
      targetId: 'player-2',
      startedRound: 1,
      expiresAfterRound: 20,
      successfulRaidCount: 0,
      exposed: false,
      exposureResolvedRaidKeys: [],
    };

    const result = processIndependentThreatPressure(state, new EventBus());

    expect(fixtureValue(result.opponentAI!.pressureByCiv['player-1']).activeIndependentThreatIds)
      .toEqual(['pirate:pirate-7']);
    expect(fixtureValue(result.opponentAI!.pressureByCiv['player-2']).activeIndependentThreatIds)
      .toEqual(['pirate:pirate-7']);
    expect(canStartIndependentThreat(result, 'player-3', 'barbarian:new'))
      .toMatchObject({ allowed: true, activeCount: 0 });
  });

  it('does not count a nearby garrison holding its camp as a third independent threat (#1771)', () => {
    let state = makePressureState('standard');
    addPirateThreat(state, 'pirate-1', 'player-1');
    addPirateThreat(state, 'pirate-2', 'player-2');
    state = workingStateOf(reserveIndependentThreatForHumans(state, 'pirate:pirate-2', ['player-1']));
    const camp = { id: 'camp-7', position: { q: 6, r: 0 }, strength: 6, spawnCooldown: 2 };
    state.barbarianCamps[camp.id] = camp;
    const garrison = createUnit('warrior', 'barbarian', camp.position, state.idCounters);
    state.units[garrison.id] = garrison;
    expect(mapDistance(state.map, garrison.position, fixtureValue(state.cities['city-1']).position)).toBe(6);

    const barbarians = processPurposefulBarbarians(state);
    expect(barbarians.opponentAI.barbarianCamps[camp.id]).toMatchObject({
      objective: 'defend',
      target: { kind: 'region', anchor: camp.position },
      assignedUnitIds: [garrison.id],
    });
    expect(barbarians.moveOrders).toEqual([]);
    expect(barbarians.attackOrders).toEqual([]);
    expect(barbarians.cityAttackOrders).toEqual([]);
    state.opponentAI = barbarians.opponentAI;

    const result = processIndependentThreatPressure(state, new EventBus());

    expect(fixtureValue(result.opponentAI!.pressureByCiv['player-1']).activeIndependentThreatIds)
      .toEqual(['pirate:pirate-1', 'pirate:pirate-2']);
  });

  it('a passive camp does not turn its raids on a human who is already at the cap (#1693)', () => {
    // A camp counts against a human only once it targets them, and nothing asked the cap when it did, so a camp that
    // had been patrolling could become a third threat. With room under the cap the same raid goes ahead.
    const raidPlanFor = (pirateCount: number) => {
      let state = makePressureState('standard');
      addPirateThreat(state, 'pirate-1', 'player-1');
      if (pirateCount > 1) {
        addPirateThreat(state, 'pirate-2', 'player-2');
        state = workingStateOf(reserveIndependentThreatForHumans(state, 'pirate:pirate-2', ['player-1']));
      }
      state = workingStateOf(processIndependentThreatPressure(state, new EventBus()));
      const campId = Array.from({ length: 40 }, (_, index) => `camp-raid-${index}`)
        .find(id => resolveBarbarianArchetype(state, id) === 'raider')!;
      const camp = { id: campId, position: { q: 6, r: 0 }, strength: 6, spawnCooldown: 2 };
      state.barbarianCamps[camp.id] = camp;
      const garrison = createUnit('warrior', 'barbarian', camp.position, state.idCounters);
      state.units[garrison.id] = garrison;
      const worker = createUnit('worker', 'player-1', { q: 3, r: 0 }, state.idCounters);
      state.units[worker.id] = worker;
      owned(state.civilizations, 'player-1').units.push(worker.id);
      return { plan: processPurposefulBarbarians(state).opponentAI.barbarianCamps[camp.id], worker };
    };

    const withRoom = raidPlanFor(1);
    expect(withRoom.plan).toMatchObject({ objective: 'raid', target: { kind: 'unit', id: withRoom.worker.id } });
    const atCap = raidPlanFor(2);
    expect(atCap.plan?.target.kind === 'unit' && atCap.plan.target.id === atCap.worker.id).toBe(false);
  });

  it('does not count a camp defending itself against someone else as a threat to a nearby human (#1693)', () => {
    // Found by the long-horizon matrix: a resurgent camp 7 tiles from a human capital switched from patrol to
    // defending itself against a city-state's axeman, and became a third independent threat to the human.
    let state = makePressureState('standard');
    addPirateThreat(state, 'pirate-1', 'player-1');
    addPirateThreat(state, 'pirate-2', 'player-2');
    state = workingStateOf(reserveIndependentThreatForHumans(state, 'pirate:pirate-2', ['player-1']));
    const camp = { id: 'camp-7', position: { q: 6, r: 0 }, strength: 6, spawnCooldown: 2 };
    state.barbarianCamps[camp.id] = camp;
    const garrison = createUnit('warrior', 'barbarian', camp.position, state.idCounters);
    state.units[garrison.id] = garrison;
    const intruder = createUnit('warrior', 'player-2', { q: 7, r: 0 }, state.idCounters);
    state.units[intruder.id] = intruder;
    owned(state.civilizations, 'player-2').units.push(intruder.id);

    const barbarians = processPurposefulBarbarians(state);
    expect(barbarians.opponentAI.barbarianCamps[camp.id]).toMatchObject({
      objective: 'defend',
      target: { kind: 'unit', id: intruder.id },
    });
    state.opponentAI = barbarians.opponentAI;

    const result = processIndependentThreatPressure(state, new EventBus());

    expect(fixtureValue(result.opponentAI!.pressureByCiv['player-1']).activeIndependentThreatIds)
      .toEqual(['pirate:pirate-1', 'pirate:pirate-2']);
    // #1934: a camp holding its ground against player-2's own unit is not a crisis aimed at player-2 either. Nothing
    // asks the cap before a camp defends itself, so counting it could carry player-2 past the cap.
    expect(fixtureValue(result.opponentAI!.pressureByCiv['player-2']).activeIndependentThreatIds)
      .not.toContain(`barbarian:${camp.id}`);
  });

  describe('a camp counts against a human only through the cap check (#1934)', () => {
    // lh-late-era-medium with an idle human seat: "player exceeded pressure cap 2". Raids a camp chooses ask the cap
    // (`canTurnIndependentThreatOn`), but the ledger also counted camps that no cap check had admitted.
    const humanAtCap = () => {
      let state = makePressureState('standard');
      addPirateThreat(state, 'pirate-1', 'player-1');
      addPirateThreat(state, 'pirate-2', 'player-2');
      state = workingStateOf(reserveIndependentThreatForHumans(state, 'pirate:pirate-2', ['player-1']));
      return workingStateOf(processIndependentThreatPressure(state, new EventBus()));
    };
    const campBeside = (state: WorkingState) => {
      const camp = { id: 'camp-7', position: { q: 6, r: 0 }, strength: 6, spawnCooldown: 2 };
      state.barbarianCamps[camp.id] = camp;
      const garrison = createUnit('warrior', 'barbarian', { q: 3, r: 0 }, state.idCounters);
      state.units[garrison.id] = garrison;
      return { camp, garrison };
    };
    const cap = (state: GameState) => getChallengeProfileForCiv(state, 'player-1').maxIndependentCrisesPerHuman;
    const ledger = (state: GameState) => fixtureValue(processIndependentThreatPressure(state, new EventBus())
      .opponentAI!.pressureByCiv['player-1']).activeIndependentThreatIds;

    it('not a camp holding its ground against the human\'s own unit', () => {
      const state = humanAtCap();
      const { camp } = campBeside(state);
      const intruder = createUnit('warrior', 'player-1', { q: 7, r: 0 }, state.idCounters);
      state.units[intruder.id] = intruder;
      owned(state.civilizations, 'player-1').units.push(intruder.id);
      state.opponentAI = processPurposefulBarbarians(state).opponentAI;
      expect(state.opponentAI.barbarianCamps[camp.id]).toMatchObject({ objective: 'defend', target: { kind: 'unit', id: intruder.id } });
      expect(ledger(state)).toEqual(['pirate:pirate-1', 'pirate:pirate-2']);
      expect(ledger(state).length).toBeLessThanOrEqual(cap(state));
    });

    it('not a camp working against someone else whose army passes near the human', () => {
      const state = humanAtCap();
      const { camp, garrison } = campBeside(state);
      const prey = createUnit('worker', 'player-3', { q: 8, r: 1 }, state.idCounters);
      state.units[prey.id] = prey;
      owned(state.civilizations, 'player-3').units.push(prey.id);
      ownedOpponentAI(state).barbarianCamps[camp.id] = {
        id: `plan-${camp.id}`, actorId: 'barbarian', objective: 'raid',
        target: { kind: 'unit', id: prey.id, lastKnownPosition: { ...prey.position } },
        theaterId: camp.id, phase: 'advancing', reasonCodes: ['opportunistic-raid'], commitment: 0.6,
        createdTurn: state.turn, reconsiderAfterTurn: state.turn + 5, expiresAfterTurn: state.turn + 20,
        lastProgressTurn: state.turn, requiredRoles: {}, assignedUnitIds: [garrison.id],
      };
      expect(mapDistance(state.map, garrison.position, fixtureValue(state.cities['city-1']).position)).toBeLessThanOrEqual(7);
      expect(ledger(state)).toEqual(['pirate:pirate-1', 'pirate:pirate-2']);
    });

    it('a raid a camp kept is dropped when its target passes to a human already at the cap', () => {
      const state = humanAtCap();
      const { camp, garrison } = campBeside(state);
      const caravan = createUnit('worker', 'player-3', { q: 5, r: 0 }, state.idCounters);
      state.units[caravan.id] = caravan;
      ownedOpponentAI(state).barbarianCamps[camp.id] = {
        id: `plan-${camp.id}`, actorId: 'barbarian', objective: 'raid',
        target: { kind: 'unit', id: caravan.id, lastKnownPosition: { ...caravan.position } },
        theaterId: camp.id, phase: 'advancing', reasonCodes: ['opportunistic-raid'], commitment: 0.6,
        createdTurn: state.turn, reconsiderAfterTurn: state.turn + 5, expiresAfterTurn: state.turn + 20,
        lastProgressTurn: state.turn, requiredRoles: {}, assignedUnitIds: [garrison.id],
      };
      // The worker changes hands: player-1, at the cap, now owns what the camp was raiding.
      state.units[caravan.id] = { ...caravan, owner: 'player-1' };
      owned(state.civilizations, 'player-1').units.push(caravan.id);
      state.opponentAI = processPurposefulBarbarians(state).opponentAI;
      const kept = state.opponentAI.barbarianCamps[camp.id];
      expect(kept?.target.kind === 'unit' && kept.target.id === caravan.id).toBe(false);
      expect(ledger(state)).toEqual(['pirate:pirate-1', 'pirate:pirate-2']);
    });
  });

  it('starts a shared resurgence only when every newly affected human has cap room', () => {
    const makeEligible = () => {
      const state = makePressureState('explorer');
      state.turn = 30;
      state.era = 3;
      owned(state.civilizations, 'player-3').isEliminated = true;
      owned(state.cities, 'city-2').position = { q: 8, r: 0 };
      owned(state.civilizations, 'player-1').lastCombatTurnByLandmass = { 'continent-0': 0 };
      owned(state.civilizations, 'player-2').lastCombatTurnByLandmass = { 'continent-0': 0 };
      owned(state, 'map').tiles = draftOf(Object.fromEntries(Array.from({ length: 9 }, (_, q) => [
        `${q},0`,
        {
          ...fixtureValue(state.map.tiles['0,0']),
          coord: { q, r: 0 },
          owner: q < 4 ? 'player-1' : q > 4 ? 'player-2' : null,
          regionKey: 'continent-0',
        },
      ])));
      return state;
    };

    const allowed = processIndependentThreatPressure(makeEligible(), new EventBus());
    const [sharedId] = fixtureValue(allowed.opponentAI!.pressureByCiv['player-1'])
      .activeIndependentThreatIds;
    expect(sharedId).toMatch(/^barbarian:camp-/);
    expect(fixtureValue(allowed.opponentAI!.pressureByCiv['player-2']).activeIndependentThreatIds)
      .toContain(sharedId);

    const blocked = makeEligible();
    addPirateThreat(blocked, 'pirate-1', 'player-2');
    ownedOpponentAI(blocked).pressureByCiv['player-2'] = {
      activeIndependentThreatIds: ['pirate:pirate-1'],
      recoveryUntilTurn: 0,
      lastResolvedThreatTurn: null,
      lastWarningTurnByKey: {},
      lastStrategicAudioTurn: null,
    };
    const blockedEvents: unknown[] = [];
    const bus = new EventBus();
    bus.on('threat:barbarian-resurgence', event => blockedEvents.push(event));

    const result = processIndependentThreatPressure(blocked, bus);

    expect(result.barbarianCamps).toEqual({});
    expect(result.idCounters.nextCampId).toBe(blocked.idCounters.nextCampId);
    expect(result.resurgentCampCooldownByCivLandmass).toBeUndefined();
    expect(blockedEvents).toEqual([]);
  });

  it('blocks migration and recovery only for new starts while leaving an existing over-cap threat alive', () => {
    const state = makePressureState('explorer');
    addPirateThreat(state, 'pirate-1', 'player-1');
    addPirateThreat(state, 'pirate-2', 'player-1');
    ownedOpponentAI(state).migrationGraceRoundsRemaining = 1;
    ownedOpponentAI(state).pressureByCiv['player-1'] = {
      activeIndependentThreatIds: ['pirate:pirate-1', 'pirate:pirate-2'],
      recoveryUntilTurn: state.turn + 3,
      lastResolvedThreatTurn: state.turn - 1,
      lastWarningTurnByKey: { existing: 4 },
      lastStrategicAudioTurn: 5,
    };

    expect(canStartIndependentThreat(state, 'player-1', 'pirate:pirate-1'))
      .toMatchObject({ allowed: true, reason: 'allowed', activeCount: 2, cap: 1 });
    expect(canStartIndependentThreat(state, 'player-1', 'barbarian:new'))
      .toMatchObject({ allowed: false, reason: 'migration-grace' });

    ownedOpponentAI(state).migrationGraceRoundsRemaining = 0;
    expect(canStartIndependentThreat(state, 'player-1', 'barbarian:new'))
      .toMatchObject({ allowed: false, reason: 'recovery' });

    const result = processIndependentThreatPressure(state, new EventBus());
    expect(result.pirates!.factions['pirate-1']).toEqual(state.pirates!.factions['pirate-1']);
    expect(fixtureValue(result.opponentAI!.pressureByCiv['player-1']).activeIndependentThreatIds)
      .toEqual(['pirate:pirate-1', 'pirate:pirate-2']);
  });

  it.each([
    ['explorer', 3],
    ['standard', 2],
    ['veteran', 1],
  ] as const)('%s begins %i rounds of recovery only after explicit destruction', (challenge, rounds) => {
    const state = makePressureState(challenge);
    addPirateThreat(state, 'pirate-1', 'player-1');
    ownedOpponentAI(state).pressureByCiv['player-1'] = {
      activeIndependentThreatIds: ['pirate:pirate-1'],
      recoveryUntilTurn: 0,
      lastResolvedThreatTurn: null,
      lastWarningTurnByKey: { retained: 2 },
      lastStrategicAudioTurn: 3,
    };
    fixtureValue(ownedPirates(state).factions['pirate-1']).intent = null;

    const retargeted = processIndependentThreatPressure(state, new EventBus());
    expect(fixtureValue(retargeted.opponentAI!.pressureByCiv['player-1']).activeIndependentThreatIds)
      .toEqual(['pirate:pirate-1']);
    expect(fixtureValue(retargeted.opponentAI!.pressureByCiv['player-1']).recoveryUntilTurn).toBe(0);

    delete ownedPirates(state).factions['pirate-1'];
    const resolved = processIndependentThreatPressure(state, new EventBus());
    expect(resolved.opponentAI!.pressureByCiv['player-1']).toEqual({
      activeIndependentThreatIds: [],
      recoveryUntilTurn: state.turn + rounds,
      lastResolvedThreatTurn: state.turn,
      lastWarningTurnByKey: { retained: 2 },
      lastStrategicAudioTurn: 3,
    });

    const repeated = processIndependentThreatPressure(resolved, new EventBus());
    expect(repeated.opponentAI!.pressureByCiv['player-1']).toEqual(
      resolved.opponentAI!.pressureByCiv['player-1'],
    );
  });

  it('starts recovery for destroyed camps and explicitly slain beasts', () => {
    const state = makePressureState('standard');
    state.barbarianCamps['camp-1'] = {
      id: 'camp-1',
      position: { q: 2, r: 0 },
      strength: 5,
      spawnCooldown: 2,
    };
    state.beasts = {
      mode: 'wild',
      lairs: {
        'lair-giant_boar': {
          id: 'lair-giant_boar',
          beastId: 'giant_boar',
          position: { q: 2, r: 0 },
          status: 'awake',
          strength: 1,
          unitIds: [],
        },
      },
      sightingsByCiv: {},
    };
    ownedOpponentAI(state).pressureByCiv['player-1'] = {
      activeIndependentThreatIds: ['barbarian:camp-1', 'beast:lair-giant_boar'],
      recoveryUntilTurn: 0,
      lastResolvedThreatTurn: null,
      lastWarningTurnByKey: {},
      lastStrategicAudioTurn: null,
    };
    const stillActive = processIndependentThreatPressure(state, new EventBus());
    expect(fixtureValue(stillActive.opponentAI!.pressureByCiv['player-1']).activeIndependentThreatIds)
      .toEqual(['barbarian:camp-1', 'beast:lair-giant_boar']);

    delete state.barbarianCamps['camp-1'];
    fixtureValue(owned(state, 'beasts').lairs['lair-giant_boar']).status = 'slain';
    const resolved = processIndependentThreatPressure(state, new EventBus());

    expect(resolved.opponentAI!.pressureByCiv['player-1']).toMatchObject({
      activeIndependentThreatIds: [],
      lastResolvedThreatTurn: state.turn,
      recoveryUntilTurn: state.turn + 2,
    });
  });

  it('reconciles a resolution before considering a same-round replacement spawn', () => {
    const state = makePressureState('standard');
    state.turn = 30;
    state.era = 3;
    owned(state.civilizations, 'player-2').isEliminated = true;
    owned(state.civilizations, 'player-3').isEliminated = true;
    owned(state.civilizations, 'player-1').lastCombatTurnByLandmass = { 'continent-0': 0 };
    state.cities = {
      'city-1': { ...fixtureValue(state.cities['city-1']), position: { q: 0, r: 0 } },
    };
    owned(state.civilizations, 'player-1').cities = ['city-1'];
    owned(state, 'map').tiles = draftOf(Object.fromEntries(Array.from({ length: 20 }, (_, q) => [
      `${q},0`,
      {
        ...fixtureValue(state.map.tiles['0,0']),
        coord: { q, r: 0 },
        owner: q < 10 ? 'player-1' : null,
        regionKey: 'continent-0',
      },
    ])));
    ownedOpponentAI(state).pressureByCiv['player-1'] = {
      activeIndependentThreatIds: ['barbarian:destroyed'],
      recoveryUntilTurn: 0,
      lastResolvedThreatTurn: null,
      lastWarningTurnByKey: {},
      lastStrategicAudioTurn: null,
    };

    const result = processIndependentThreatPressure(state, new EventBus());

    expect(result.barbarianCamps).toEqual({});
    expect(result.opponentAI!.pressureByCiv['player-1']).toMatchObject({
      activeIndependentThreatIds: [],
      recoveryUntilTurn: state.turn + 2,
      lastResolvedThreatTurn: state.turn,
    });
  });

  it('counts only barbarians, modern pirates, and materially threatening awake beasts', () => {
    const state = makePressureState();
    state.civilizations.ai = {
      ...makeHuman('ai', 'ai-city', { q: 9, r: 0 }),
      isHuman: false,
    };
    state.cities['ai-city'] = { id: 'ai-city', owner: 'ai', position: { q: 9, r: 0 } } as any;
    ownedDiplomacy(owned(state.civilizations, 'player-1')).atWarWith = ['ai', 'player-2'];
    state.minorCivs.minor = { id: 'minor', isDestroyed: false } as any;
    state.units.rebel = { id: 'rebel', owner: 'rebels', position: { q: 0, r: 1 } } as any;
    state.beasts = {
      mode: 'wild',
      lairs: {
        'lair-giant_boar': {
          id: 'lair-giant_boar',
          beastId: 'giant_boar',
          position: { q: 2, r: 0 },
          status: 'awake',
          strength: 1,
          unitIds: [],
        },
      },
      sightingsByCiv: {},
    };

    expect(deriveActiveIndependentThreatIds(state, 'player-1'))
      .toEqual(['beast:lair-giant_boar']);
  });
});

describe('continent-map-generator landmass tagging', () => {
  it('assigns regionKey to all non-ocean tiles', () => {
    const { map } = generateContinentMap(40, 40, 'continent-test');
    const landTiles = Object.values(map.tiles).filter(
      t => t.terrain !== 'ocean' && t.terrain !== 'coast'
    );
    expect(landTiles.length).toBeGreaterThan(0);
    for (const tile of landTiles) {
      expect(tile.regionKey).toMatch(/^(continent|island)-\d+$/);
    }
  });
});

describe('empireShare', () => {
  it('returns ~0.8 when 8 of 10 viable tiles are owned by player', () => {
    const state = makeTestState();
    const share = empireShare(state, 'p1', 'continent-0');
    expect(share).toBeCloseTo(0.8, 1);
  });

  it('returns 0 when player owns no tiles', () => {
    const state = makeTestState();
    Object.values(owned(state, 'map').tiles).forEach(t => { if (t.owner === 'p1') t.owner = null; });
    expect(empireShare(state, 'p1', 'continent-0')).toBe(0);
  });
});

describe('computeThreatScore', () => {
  it('returns ~1 for era-1 player with no empire share and 0 idle turns', () => {
    const state = makeTestState({ era: 1, turn: 5 });
    // Remove all ownership so empireShare = 0
    Object.values(owned(state, 'map').tiles).forEach(t => { if (t.owner === 'p1') t.owner = null; });
    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = { 'continent-0': 5 }; // no idle
    const score = computeThreatScore(state, 'p1', 'continent-0');
    expect(score).toBeGreaterThan(0);
    expect(score).toBeCloseTo(1.0, 1); // era 1 × (1 + 0 + 0) = 1.0
  });

  it('returns > 5 for era-2 dominant player with 10 idle turns', () => {
    const state = makeTestState({ era: 2, turn: 20 });
    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = { 'continent-0': 10 };
    const score = computeThreatScore(state, 'p1', 'continent-0');
    expect(score).toBeGreaterThan(5);
  });

  it('returns 0 for AI civ when aiPressure is off', () => {
    const state = makeTestState();
    owned(state.civilizations, 'p1').isHuman = false;
    state.settings = { ...state.settings, aiPressure: 'off' };
    expect(computeThreatScore(state, 'p1', 'continent-0')).toBe(0);
  });

  it('is nonzero for AI civ when aiPressure is "pirates" (default since #528 MR2)', () => {
    const state = makeTestState({ era: 2, turn: 20 });
    owned(state.civilizations, 'p1').isHuman = false;
    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = { 'continent-0': 10 };
    expect(computeThreatScore(state, 'p1', 'continent-0')).toBeGreaterThan(0);
  });

  it('returns 0 when civ has no city on landmass', () => {
    const state = makeTestState();
    owned(state.civilizations, 'p1').cities = [];
    expect(computeThreatScore(state, 'p1', 'continent-0')).toBe(0);
  });

  it('uses the target civilization personal era rather than World Age', () => {
    const state = makeTestState({ era: 4, turn: 20 });
    owned(owned(state.civilizations, 'p1'), 'techState').completed = [];
    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = { 'continent-0': 10 };

    expect(computeThreatScore(state, 'p1', 'continent-0')).toBeLessThan(4);
  });
});

describe('nearestLandmassId', () => {
  it('finds continent-0 from adjacent ocean tile', () => {
    const state = makeTestState();
    // tile '0,1' is ocean adjacent to '0,0' which has regionKey continent-0
    const id = nearestLandmassId({ q: 0, r: 1 }, state.map);
    expect(id).toBe('continent-0');
  });

  it('returns null when no land within 10 tiles', () => {
    const state = makeTestState();
    // Replace all land tiles with ocean
    for (const key of Object.keys(state.map.tiles)) {
      owned(state, 'map').tiles[key] = { ...draftOf(fixtureValue(state.map.tiles[key])), terrain: 'ocean', regionKey: undefined };
    }
    const id = nearestLandmassId({ q: 0, r: 0 }, state.map);
    expect(id).toBeNull();
  });
});

describe('recordCombatForCiv', () => {
  it('updates lastCombatTurnByLandmass for the combat landmass', () => {
    const state = makeTestState({ turn: 15 });
    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = {};
    // tile '0,0' has regionKey 'continent-0'
    const updated = recordCombatForCiv(state, 'p1', { q: 0, r: 0 });
    expect(fixtureValue(updated.civilizations['p1']).lastCombatTurnByLandmass?.['continent-0']).toBe(15);
  });

  it('uses nearestLandmassId when the combat tile has no regionKey', () => {
    const state = makeTestState({ turn: 20 });
    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = {};
    // tile '0,1' is ocean with no regionKey, but adjacent to continent-0
    const updated = recordCombatForCiv(state, 'p1', { q: 0, r: 1 });
    expect(fixtureValue(updated.civilizations['p1']).lastCombatTurnByLandmass?.['continent-0']).toBe(20);
  });

  it('ignores dead and air-based human units when attributing nearby barbarian camp threats', () => {
    const state = makeTestState({ turn: 20, opponentAI: createEmptyOpponentAIState() });
    state.cities = {};
    owned(state.civilizations, 'p1').isHuman = true;
    owned(state.civilizations, 'p1').cities = [];
    state.barbarianCamps = {
      'camp-1': { id: 'camp-1', position: { q: 5, r: 0 }, strength: 5 } as any,
    };
    state.units = {
      'u-dead': {
        id: 'u-dead', type: 'warrior', owner: 'p1', position: { q: 5, r: 0 },
        health: 0, movementPointsLeft: 2, hasMoved: false, hasActed: false,
      } as any,
      'u-based': {
        id: 'u-based', type: 'biplane', owner: 'p1', position: { q: 5, r: 0 },
        health: 100, movementPointsLeft: 2, hasMoved: false, hasActed: false,
        airBase: { kind: 'city', cityId: 'c1' },
      } as any,
    };
    owned(state.civilizations, 'p1').units = ['u-dead', 'u-based'];

    const updated = processIndependentThreatPressure(state, new EventBus());
    expect(updated.opponentAI?.pressureByCiv['p1']?.activeIndependentThreatIds ?? []).toEqual([]);

    const withLiveUnit = {
      ...state,
      units: {
        ...state.units,
        'u-live': {
          id: 'u-live', type: 'warrior', owner: 'p1', position: { q: 5, r: 0 },
          health: 100, movementPointsLeft: 2, hasMoved: false, hasActed: false,
        } as any,
      },
      civilizations: {
        ...state.civilizations,
        p1: { ...state.civilizations['p1']!, units: ['u-dead', 'u-based', 'u-live'] },
      },
    };
    const withThreat = processIndependentThreatPressure(withLiveUnit, new EventBus());
    expect(withThreat.opponentAI?.pressureByCiv['p1']?.activeIndependentThreatIds ?? []).toEqual([]);
  });

  it('clamps future or non-finite lastCombatTurnByLandmass to zero idle turns in computeThreatScore', () => {
    const state = makeTestState({ turn: 10 });
    owned(state.civilizations, 'p1').isHuman = true;
    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = { 'continent-0': 10 };
    const baseline = computeThreatScore(state, 'p1', 'continent-0');

    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = { 'continent-0': 99 };
    expect(computeThreatScore(state, 'p1', 'continent-0')).toBe(baseline);

    owned(state.civilizations, 'p1').lastCombatTurnByLandmass = { 'continent-0': Number.NaN };
    expect(computeThreatScore(state, 'p1', 'continent-0')).toBe(baseline);
  });

  it('ignores dead targeted units when deriving pirate threat pressure', () => {
    const state = makeTestState({ turn: 10 });
    owned(state.civilizations, 'p1').isHuman = true;
    state.units['dead-target'] = {
      id: 'dead-target', type: 'warrior', owner: 'p1', position: { q: 1, r: 0 },
      health: 0, movementPointsLeft: 0, hasMoved: false, hasActed: false, isResting: false, experience: 0,
    };
    state.pirates = {
      version: 1,
      factions: {
        'pirate-99': {
          id: 'pirate-99',
          name: 'Corsairs',
          spawnedRound: 1,
          behavior: 'raiding',
          maritimeStage: 1,
          notoriety: 0,
          shipIds: [],
          headquarters: { kind: 'coastal-enclave', position: { q: 2, r: 0 }, integrity: 100, maxIntegrity: 100 },
          tributeByCiv: {},
          demandByCiv: {},
          contract: null,
          intent: { kind: 'raid', targetUnitId: 'dead-target', plannedRound: 10 },
          transitionGuards: { emittedEventKeys: [] },
        },
      },
      history: [],
      pressure: { value: 0, suppression: [] },
      intelByCiv: {},
      nextSpawnCheckTurn: 0,
      activatedTurn: 0,
      activationWarningDeliveredByCiv: {},
    } as GameState['pirates'];
    expect(deriveActiveIndependentThreatIds(state, 'p1')).toEqual([]);

    const recState = makeTestState({ opponentAI: createEmptyOpponentAIState(), turn: 15 });
    owned(recState.civilizations, 'p1').isHuman = true;
    const recStateWithRecovery: GameState = {
      ...recState,
      opponentAI: {
        ...recState.opponentAI!,
        pressureByCiv: {
          ...recState.opponentAI!.pressureByCiv,
          p1: {
            activeIndependentThreatIds: [],
            recoveryUntilTurn: Number.POSITIVE_INFINITY,
            lastResolvedThreatTurn: null,
            lastWarningTurnByKey: {},
            lastStrategicAudioTurn: null,
          },
        },
      },
    };
    expect(canStartIndependentThreat(recStateWithRecovery, 'p1', 'barbarian:camp-1').allowed).toBe(true);

    const infTargetState = {
      ...state,
      units: {
        'dead-target': { ...state.units['dead-target']!, health: Number.POSITIVE_INFINITY },
      },
    };
    expect(deriveActiveIndependentThreatIds(infTargetState, 'p1')).toEqual([]);
  });

  it('does not write non-finite recoveryUntilTurn when state.turn is non-finite', () => {
    const base = makeTestState({ opponentAI: createEmptyOpponentAIState(), turn: Number.NaN });
    owned(base.civilizations, 'p1').isHuman = true;
    ownedOpponentAI(base).pressureByCiv.p1 = {
      activeIndependentThreatIds: ['barbarian:camp-old'],
      recoveryUntilTurn: 12,
      lastResolvedThreatTurn: 8,
      lastWarningTurnByKey: {},
      lastStrategicAudioTurn: null,
    };
    const next = processIndependentThreatPressure(base, new EventBus());
    expect(next.opponentAI!.pressureByCiv.p1!.recoveryUntilTurn).toBe(12);
    expect(next.opponentAI!.pressureByCiv.p1!.lastResolvedThreatTurn).toBe(8);
  });

  it('ignores dead targeted units in barbarianPlanTurnedOn', async () => {
    const { barbarianPlanTurnedOn } = await import('@/systems/threat-pressure-system');
    const state = makeTestState({ turn: 10 });
    state.units['dead-prey'] = {
      id: 'dead-prey', type: 'worker', owner: 'p1', position: { q: 2, r: 0 },
      health: 0, movementPointsLeft: 2, hasMoved: false, hasActed: false, isResting: false, experience: 0,
    };
    const plan = {
      id: 'plan-dead-prey', actorId: 'barbarian', objective: 'raid',
      target: { kind: 'unit', id: 'dead-prey', lastKnownPosition: { q: 2, r: 0 } },
      theaterId: 'camp-1', phase: 'advancing', reasonCodes: [], commitment: 0.5,
      createdTurn: 10, reconsiderAfterTurn: 15, expiresAfterTurn: 20, lastProgressTurn: 10,
      requiredRoles: {}, assignedUnitIds: [],
    } as any;
    expect(barbarianPlanTurnedOn(state, plan)).toBeNull();
  });
});
