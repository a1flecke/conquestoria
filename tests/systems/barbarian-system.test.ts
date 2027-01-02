import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { vi } from 'vitest';
import { resolveUnitMoveIntent } from '@/domain/units/movement-validation.queries';
import { spawnBarbarianCamp } from '@/systems/barbarian-camp-placement';
import {
  processBarbarians,
  processPurposefulBarbarians,
  getBarbarianRosterForEra,
  destroyCamp,
  applyCampDestruction,
} from '@/systems/barbarian-system';
import type { GameMap, BarbarianCamp, UnitType, HexCoord, MinorCivState } from '@/core/types';
import { generateMap } from '@/engine/worldgen/map-generator';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { checkCampEvolution, conquestMinorCiv } from '@/domain/minor-civs/minor-civ.turn';
import { hasCityGarrison } from '@/domain/combat/city-siege.queries';
import { MINOR_CIV_DEFINITIONS } from '@/domain/civs';
import { minorCivsPhase } from '@/engine/turn/round-phases/minor-civs';
import { createRoundPhaseContext } from '@/engine/turn/round-phases';
import { EventBus } from '@/kernel/event-bus';
import { normalizeLoadedState as normalizeLoadedStateForTest } from '@/engine/persistence/save-state-normalization';
import { parseSaveFile, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { applyPillageToState } from '@/domain/logistics/pillage.commands';
import { executeUnitMove } from '@/domain/units/movement.commands';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { selectBarbarianReinforcement } from '@/systems/barbarian-force-composer';
import { getBarbarianArchetypeDefinition, resolveBarbarianArchetype, type BarbarianArchetype } from '@/systems/barbarian-archetype';
import { assertNoIllegalBlockingOccupancy, assertSaveStateInvariants } from '../helpers/save-state-invariants';
import { owned, ownedAll, ownedDiplomacy, ownedOpponentAI } from '../helpers/owned-state';
import { createMicroBoard, createSmallGameBoard } from '../helpers/micro-board';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('spawnBarbarianCamp', () => {
  let map: GameMap;

  beforeAll(() => {
    map = generateMap(30, 30, 'barb-test');
  });

  it('creates a camp on a valid land tile', () => {
    const camp = spawnBarbarianCamp(map, [], [], 42, mkC());
    const tile = map.tiles[hexKey(camp!.position)];
    expect(['ocean', 'coast', 'mountain']).not.toContain(fixtureValue(tile).terrain);
  });

  it('avoids spawning near cities', () => {
    const cityPositions = [{ q: 15, r: 15 }];
    const camp = spawnBarbarianCamp(map, cityPositions, [], 99, mkC());
    expect(hexDistance(camp!.position, { q: 15, r: 15 })).toBeGreaterThan(5);
  });

  it('rejects a candidate that is only far by raw distance but adjacent across the wrap seam (issue #520)', () => {
    const wrapMap = generateMap(30, 12, 'barb-wrap-placement');
    wrapMap.wrapsHorizontally = true;
    for (const tile of Object.values(wrapMap.tiles)) {
      tile.terrain = 'ocean';
    }
    fixtureValue(wrapMap.tiles['29,5']).terrain = 'grassland';
    const cityPos = { q: 0, r: 5 };

    const camp = spawnBarbarianCamp(wrapMap, [cityPos], [], 12345, mkC());

    expect(camp).toBeNull();
  });

  it('never chooses a tile a live unit already occupies (regression)', () => {
    // A crisis-driven barbarian hunt (spawnBarbarianHunt in crisis-system.ts) calls this
    // mid-game, when units already exist on the map. Without an occupancy exclusion, a
    // camp could land directly on an existing unit's tile, tripping
    // assertNoIllegalBlockingOccupancy for that unit's owner the moment the camp exists.
    // No cityPositions/existingCamps constraint here -- isolate the occupancy check alone,
    // away from the city-distance and wrap-seam filters exercised by the tests above.
    const onlyCandidateMap = generateMap(30, 12, 'barb-occupied-placement');
    for (const tile of Object.values(onlyCandidateMap.tiles)) {
      tile.terrain = 'ocean';
    }
    fixtureValue(onlyCandidateMap.tiles['15,5']).terrain = 'grassland';
    const occupiedHexKeys = new Set([hexKey({ q: 15, r: 5 })]);

    const camp = spawnBarbarianCamp(onlyCandidateMap, [], [], 12345, mkC(), occupiedHexKeys);

    expect(camp).toBeNull();
  });
});

describe('camp pressure cleanup', () => {
  it('removes a camp pressure record when the camp is destroyed', () => {
    const state = createSmallGameBoard({ seed: 'camp-pressure-cleanup', civs: { player: { civType: 'rome' } } });
    state.barbarianCamps = {
      'camp-a-alt-4': { id: 'camp-a-alt-4', position: { q: 3, r: 3 }, strength: 5, spawnCooldown: 3 },
    };
    state.barbarianCampPressure = { 'camp-a-alt-4': { armorLastObservedTurn: state.turn } };

    expect(applyCampDestruction(state, 'player', 'camp-a-alt-4', state.turn).state.barbarianCampPressure)
      .toEqual({});
  });
});

describe('destroyCamp', () => {
  it('returns gold reward', () => {
    const camp: BarbarianCamp = {
      id: 'camp-1', position: { q: 10, r: 10 },
      strength: 5, spawnCooldown: 3,
    };
    const reward = destroyCamp(camp);
    expect(reward).toBeGreaterThan(0);
  });

  it('keeps the military facts and plan resolutions already recorded when a camp falls', () => {
    const state = createSmallGameBoard({ seed: 'wonder-history-camp-keeps', civs: { player: { civType: 'egypt' } } });
    const fact = { id: 'fact-1', kind: 'surviving-combat-win' as const, civId: 'player', unitId: 'unit-1', role: 'frontline' as const, turn: 3 };
    const resolution = { civId: 'player', planId: 'mesh', definitionId: 'research-mesh', cityId: 'city-1', stable: true, turn: 2 };
    state.legendaryWonderHistory = { destroyedStrongholds: [], discoveredSites: [], militaryFacts: [fact], networkPlanResolutions: [resolution] };
    state.barbarianCamps = { 'camp-1': { id: 'camp-1', position: { q: 4, r: 4 }, strength: 5, spawnCooldown: 0 } };

    const history = applyCampDestruction(state, 'player', 'camp-1', 25).state.legendaryWonderHistory;

    expect(history?.militaryFacts).toEqual([fact]);
    expect(history?.networkPlanResolutions).toEqual([resolution]);
  });

  it('records the destroying civ and camp position when a barbarian camp falls', () => {
    const state = createSmallGameBoard({ seed: 'wonder-history', civs: { player: { civType: 'egypt' } } });
    state.legendaryWonderHistory = { destroyedStrongholds: [], discoveredSites: [] };
    state.barbarianCamps = {
      'camp-1': {
        id: 'camp-1',
        position: { q: 4, r: 4 },
        strength: 5,
        spawnCooldown: 0,
      },
    };

    const result = applyCampDestruction(state, 'player', 'camp-1', 25);

    expect(result.state.legendaryWonderHistory?.destroyedStrongholds).toContainEqual({
      civId: 'player',
      campId: 'camp-1',
      position: { q: 4, r: 4 },
      turn: 25,
    });
    expect(result.state.barbarianCamps['camp-1']).toBeUndefined();
    expect(result.reward).toBeGreaterThan(0);
  });

  it('records the killer civ on a Hunt crisis (MR3) when its bandit camp is destroyed', () => {
    const state = createSmallGameBoard({ seed: 'hunt-camp-a-alt-4ttribution', civs: { player: { civType: 'egypt' } } });
    state.barbarianCamps['camp-1'] = {
      id: 'camp-1', position: { q: 4, r: 4 }, strength: 5, spawnCooldown: 0, banditLordName: 'Test Lord',
    };
    state.activeCrises = {
      'crisis-1': {
        id: 'crisis-1', flavorId: 'bandit-uprising', archetype: 'hunt', targetCivId: 'ai-1',
        cityIds: [], tileKeys: [], startedTurn: 1, stage: 'menacing', turnsInStage: 1,
        huntEntityId: 'camp-1', foeName: 'Test Lord',
      },
    };

    const result = applyCampDestruction(state, 'player', 'camp-1', state.turn);

    expect(fixtureValue(result.state.activeCrises!['crisis-1']).lastHuntKillerCivId).toBe('player');
  });

  it('completes the matching camp quest at the destruction source', () => {
    const state = createSmallGameBoard({ seed: 'camp-quest-source', civs: { player: { civType: 'egypt' } } });
    const minorCivId = Object.keys(state.minorCivs)[0];
    state.barbarianCamps['camp-1'] = {
      id: 'camp-1', position: { q: 4, r: 4 }, strength: 5, spawnCooldown: 0,
    };
    owned(state.minorCivs, fixtureValue(minorCivId)).activeQuests.player = {
      id: 'quest-camp', type: 'destroy_camp', description: 'Destroy the camp',
      target: { type: 'destroy_camp', campId: 'camp-1', position: { q: 4, r: 4 } }, reward: { relationshipBonus: 10 },
      progress: 0, status: 'active', turnIssued: state.turn, expiresOnTurn: state.turn + 20,
    };

    const result = applyCampDestruction(state, 'player', 'camp-1', state.turn);

    expect(result.questTransitions.some(transition => transition.type === 'completed')).toBe(true);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).activeQuests.player).toBeUndefined();
  });
});

describe('barbarian camp strength normalization', () => {
  it('clamps a legacy camp above the active-force ceiling even when it is not due', () => {
    const map = generateMap(12, 12, 'legacy-barbarian-strength');
    const result = processBarbarians([
      { id: 'legacy-camp', position: { q: 3, r: 3 }, strength: 13, spawnCooldown: 2 },
    ], map, [], 17);

    expect(result.spawnedUnits).toEqual([]);
    expect(result.updatedCamps).toEqual([
      expect.objectContaining({ id: 'legacy-camp', strength: 10, spawnCooldown: 1 }),
    ]);
  });
});

describe('processBarbarians', () => {
  it('decrements spawn cooldown', () => {
    const camp: BarbarianCamp = {
      id: 'camp-1', position: { q: 10, r: 10 },
      strength: 5, spawnCooldown: 3,
    };
    const result = processBarbarians([camp], generateMap(30, 30, 'barb-proc'), [], 123);
    expect(fixtureValue(result.updatedCamps[0]).spawnCooldown).toBe(2);
  });

  it('targets a combat defender before a stacked settler', () => {
    const map = generateMap(30, 30, 'barb-stack-target');
    const barbarian = createUnit('warrior', 'barbarian', { q: 10, r: 10 }, mkC());
    barbarian.id = 'barb';
    const settler = createUnit('settler', 'player', { q: 11, r: 10 }, mkC());
    settler.id = 'settler-first';
    const warrior = createUnit('warrior', 'player', { q: 11, r: 10 }, mkC());
    warrior.id = 'warrior-second';

    const result = processBarbarians([], map, [settler, warrior], 42, [barbarian]);

    expect(result.attackOrders).toContainEqual({
      attackerUnitId: 'barb',
      defenderUnitId: 'warrior-second',
    });
  });

  it('does not let barbarian melee units attack non-adjacent targets', () => {
    const map = generateMap(30, 30, 'barb-melee-range');
    const barbarian = createUnit('warrior', 'barbarian', { q: 10, r: 10 }, mkC());
    barbarian.id = 'barb';
    const warrior = createUnit('warrior', 'player', { q: 12, r: 10 }, mkC());
    warrior.id = 'player-warrior';

    const result = processBarbarians([], map, [warrior], 42, [barbarian]);

    expect(result.attackOrders).toHaveLength(0);
  });

  it('uses wrapped distance when barbarian melee units attack across the horizontal edge', () => {
    const map = generateMap(10, 6, 'barb-wrap-range');
    map.wrapsHorizontally = true;
    const barbarian = createUnit('warrior', 'barbarian', { q: 0, r: 2 }, mkC());
    barbarian.id = 'barb';
    const warrior = createUnit('warrior', 'player', { q: 9, r: 2 }, mkC());
    warrior.id = 'player-warrior';

    const result = processBarbarians([], map, [warrior], 42, [barbarian]);

    expect(result.attackOrders).toContainEqual({
      attackerUnitId: 'barb',
      defenderUnitId: 'player-warrior',
    });
  });
});

describe('processPurposefulBarbarians', () => {
  function purposefulState() {
    const state = createSmallGameBoard({ seed: 'purposeful-barbarians' });
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = 'plains';
      tile.elevation = 'lowland';
      tile.resource = null;
      tile.improvement = 'none';
      tile.improvementTurnsLeft = 0;
    }
    state.barbarianCamps = {
      'camp-a-alt-4': {
        id: 'camp-a-alt-4',
        position: { q: 5, r: 5 },
        strength: 6,
        spawnCooldown: 4,
      },
    };
    state.units = {};
    state.cities = {};
    owned(state.civilizations, 'player').cities = [];
    owned(state.civilizations, 'player').units = [];
    state.opponentAI = undefined;
    return state;
  }

  it('walks around a foreign city that stands between it and its patrol (#2301)', () => {
    const state = createMicroBoard({
      seed: 'raider-behind-city', width: 10, height: 14,
      civs: { player: { units: [] }, 'ai-1': { units: [], cities: [{ q: 2, r: 8 }] } },
      camps: [{ id: 'camp-1', at: { q: 2, r: 2 } }],
      units: [{ type: 'warrior', owner: 'barbarian', at: { q: 2, r: 9 } }],
    });
    const raider = fixtureValue(Object.values(state.units)[0]);

    const step = fixtureValue(processPurposefulBarbarians(state).moveOrders[0]);

    expect(step.unitId).toBe(raider.id);
    expect(resolveUnitMoveIntent(state, raider.id, step.toCoord, { actor: 'world' })).toMatchObject({ ok: true });
  });

  it('goes round a wall with one gap instead of stepping back and forth (#2301)', () => {
    const rubble = ['6,4', '0,0', '0,1', '6,2', '0,2', '0,3', '6,1'];
    const wall = [0, 1, 2, 4, 5, 6, 7, 8].map(r => `5,${r}`);
    const state = createMicroBoard({
      seed: 'raider-wall', width: 12, height: 9, turn: 40,
      tiles: Object.fromEntries([...rubble, ...wall].map(key => [key, { terrain: 'mountain' as const }])),
      civs: { player: { units: [] }, 'ai-1': { units: [] } },
      camps: [{ id: 'camp-1', at: { q: 6, r: 0 } }],
      units: [{ type: 'warrior', owner: 'barbarian', at: { q: 4, r: 3 } }],
    });
    const raider = fixtureValue(Object.values(state.units)[0]);
    const visited: string[] = [];

    for (let step = 0; step < 8; step++) {
      const planned = processPurposefulBarbarians(state);
      state.opponentAI = planned.opponentAI;
      state.turn += 1;
      const order = planned.moveOrders.find(candidate => candidate.unitId === raider.id);
      if (!order) break;
      owned(state.units, raider.id).position = order.toCoord;
      visited.push(`${order.toCoord.q},${order.toCoord.r}`);
    }

    expect(new Set(visited).size).toBe(visited.length);
    // The first full turn's march (#2312) goes through the gap at 5,3 and comes out beyond the wall.
    expect(visited[0]).toBe('6,3');
  });

  it('adopts a nearby raider and prefers an exposed worker over a farther city', () => {
    const state = purposefulState();
    const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
    raider.id = 'raider';
    const worker = createUnit('worker', 'player', { q: 7, r: 5 }, state.idCounters);
    worker.id = 'worker';
    state.units = { raider, worker };
    owned(state.civilizations, 'player').units = [worker.id];
    state.cities.far = {
      id: 'far',
      owner: 'player',
      position: { q: 10, r: 5 },
      hp: 30,
    } as never;
    owned(state.civilizations, 'player').cities = ['far'];

    const first = processPurposefulBarbarians(state);
    expect(first.opponentAI.barbarianHomeCampByUnitId.raider).toBe('camp-a-alt-4');
    expect(first.opponentAI.barbarianCamps['camp-a-alt-4']).toMatchObject({
      objective: 'raid',
      target: { kind: 'unit', id: 'worker' },
    });

    const persisted = processPurposefulBarbarians({
      ...state,
      opponentAI: first.opponentAI,
      turn: state.turn + 1,
    });
    expect(fixtureValue(persisted.opponentAI.barbarianCamps['camp-a-alt-4']).target).toMatchObject({
      kind: 'unit',
      id: 'worker',
    });
  });

  it('raids every land trade tier, not just the first caravan (#1503)', () => {
    // The old filter was `unit.type === 'worker' || unit.type === 'caravan'`, so the upgraded land
    // wagons were invisible. The shared trade-role query derives the roster from the catalog.
    for (const type of ['caravan', 'merchant_wagon', 'freight_convoy'] as UnitType[]) {
      const state = purposefulState();
      const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
      raider.id = 'raider';
      const trader = createUnit(type, 'player', { q: 7, r: 5 }, state.idCounters);
      trader.id = `trader-${type}`;
      state.units = { raider, [trader.id]: trader };
      owned(state.civilizations, 'player').units = [trader.id];

      const result = processPurposefulBarbarians(state);
      expect(result.opponentAI.barbarianCamps['camp-a-alt-4'], `${type} generates a raid plan`)
        .toMatchObject({ objective: 'raid', target: { kind: 'unit', id: trader.id } });
    }
  });

  it('prefers any trader over a nearer worker, then the nearest trader (#1503)', () => {
    const state = purposefulState();
    const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
    raider.id = 'raider';
    const worker = createUnit('worker', 'player', { q: 6, r: 5 }, state.idCounters);
    worker.id = 'near-worker';
    const farWagon = createUnit('merchant_wagon', 'player', { q: 9, r: 5 }, state.idCounters);
    farWagon.id = 'far-wagon';
    const nearWagon = createUnit('freight_convoy', 'player', { q: 7, r: 5 }, state.idCounters);
    nearWagon.id = 'near-wagon';
    state.units = { raider, 'near-worker': worker, 'far-wagon': farWagon, 'near-wagon': nearWagon };
    owned(state.civilizations, 'player').units = [worker.id, farWagon.id, nearWagon.id];

    const result = processPurposefulBarbarians(state);
    // Traders outrank the adjacent worker; of the two traders, the nearer one is chosen.
    expect(fixtureValue(result.opponentAI.barbarianCamps['camp-a-alt-4']).target)
      .toMatchObject({ kind: 'unit', id: 'near-wagon' });
  });

  it('does not let a land camp raid an air trade tier (#1503)', () => {
    const state = purposefulState();
    const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
    raider.id = 'raider';
    const freighter = createUnit('air_freighter', 'player', { q: 7, r: 5 }, state.idCounters);
    freighter.id = 'air-freighter';
    state.units = { raider, 'air-freighter': freighter };
    owned(state.civilizations, 'player').units = [freighter.id];

    const result = processPurposefulBarbarians(state);
    const plan = result.opponentAI.barbarianCamps['camp-a-alt-4'] as
      | { target?: { kind?: string; id?: string } }
      | undefined;
    const targetId = plan?.target?.kind === 'unit' ? plan.target.id : undefined;
    expect(targetId).not.toBe('air-freighter');
  });

  it('uses the visible target owner challenge instead of the game-wide setting for raid priority', () => {
    const state = purposefulState();
    state.opponentChallenge = 'veteran';
    owned(state.civilizations, 'player').challenge = 'explorer';
    const worker = createUnit('worker', 'player', { q: 7, r: 5 }, state.idCounters);
    worker.id = 'visible-worker';
    state.units = { [worker.id]: worker };
    owned(state.civilizations, 'player').units = [worker.id];
    owned(state, 'map').tiles['6,5'] = {
      ...draftOf(state.map.tiles['6,5']!), owner: 'player', resource: 'iron', improvement: 'mine', improvementTurnsLeft: 0,
    };

    const result = processPurposefulBarbarians(state);

    expect(fixtureValue(result.opponentAI.barbarianCamps['camp-a-alt-4']).target)
      .toMatchObject({ kind: 'unit', id: worker.id });
  });

  it('uses Standard raid priority against an AI target regardless of the game-wide setting', () => {
    const state = purposefulState();
    state.opponentChallenge = 'veteran';
    owned(state.civilizations, 'player').isHuman = false;
    const worker = createUnit('worker', 'player', { q: 7, r: 5 }, state.idCounters);
    worker.id = 'ai-worker';
    state.units = { [worker.id]: worker };
    owned(state.civilizations, 'player').units = [worker.id];
    owned(state, 'map').tiles['6,5'] = {
      ...draftOf(state.map.tiles['6,5']!), owner: 'player', resource: 'iron', improvement: 'mine', improvementTurnsLeft: 0,
    };

    expect(fixtureValue(processPurposefulBarbarians(state).opponentAI.barbarianCamps['camp-a-alt-4']).target)
      .toMatchObject({ kind: 'unit', id: worker.id });
  });

  it('preempts raids to defend a camp and never senses beyond radius seven', () => {
    const state = purposefulState();
    const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
    raider.id = 'raider';
    const defender = createUnit('warrior', 'player', { q: 8, r: 5 }, state.idCounters);
    defender.id = 'camp-threat';
    const unseenWorker = createUnit('worker', 'player', { q: 14, r: 5 }, state.idCounters);
    unseenWorker.id = 'unseen-worker';
    state.units = { raider, defender, unseenWorker };
    owned(state.civilizations, 'player').units = [defender.id, unseenWorker.id];

    const result = processPurposefulBarbarians(state);

    expect(result.opponentAI.barbarianCamps['camp-a-alt-4']).toMatchObject({
      objective: 'defend',
      target: { kind: 'unit', id: 'camp-threat' },
    });
    expect(JSON.stringify(result.opponentAI)).not.toContain('unseen-worker');
  });

  it('records only camp-sensed armor pressure for the next reinforcement slice', () => {
    const state = purposefulState();
    const nearbyTank = createUnit('tank', 'player', { q: 7, r: 5 }, state.idCounters);
    const distantTank = createUnit('tank', 'player', { q: 20, r: 5 }, state.idCounters);
    state.units = { [nearbyTank.id]: nearbyTank, [distantTank.id]: distantTank };
    owned(state.civilizations, 'player').units = [nearbyTank.id, distantTank.id];

    const result = processPurposefulBarbarians(state);

    expect(result.barbarianCampPressure).toEqual({ 'camp-a-alt-4': { armorLastObservedTurn: state.turn } });
    expect(JSON.stringify(result.barbarianCampPressure)).not.toContain(distantTank.id);
  });

  it('uses the deterministic catalog selector for a due camp reinforcement', () => {
    const state = purposefulState();
    state.turn = 20;
    state.barbarianCamps['camp-a-alt-4'] = { ...fixtureValue(state.barbarianCamps['camp-a-alt-4']), spawnCooldown: 1 };
    state.cities.town = { id: 'town', owner: 'player', position: { q: 7, r: 5 }, hp: 50 } as never;
    owned(state.civilizations, 'player').cities = ['town'];
    owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE
      .filter(tech => tech.era <= 10)
      .map(tech => tech.id);
    state.barbarianCampPressure = { 'camp-a-alt-4': { armorLastObservedTurn: 20, airLastObservedTurn: 20 } };

    const seed = [...`${state.gameId ?? 'game'}:${state.turn}:camp-a-alt-4`]
      .reduce((value, character) => (value * 31 + character.charCodeAt(0)) >>> 0, 1);
    const archetype = resolveBarbarianArchetype(state, 'camp-a-alt-4');
    const expected = selectBarbarianReinforcement({
      era: 10, assignedUnitTypes: [], observedThreats: ['armor', 'air'], escalated: false, seed,
      roleWeightMultipliers: getBarbarianArchetypeDefinition(archetype).roleWeightMultipliers,
    });

    expect(processPurposefulBarbarians(state).spawnedUnits)
      .toContainEqual(expect.objectContaining({ campId: 'camp-a-alt-4', unitType: expected }));
  });

  // #994: the same defect family the AI-playability run caught in beast-system.ts. The spawn
  // candidate filter here only ever excluded already-occupied unit tiles, never a foreign city
  // or pirate enclave — a raider could spawn directly onto one the instant the camp's own tile
  // is unavailable (e.g. already holding an assigned raider).
  it('does not spawn a raider onto a foreign city tile adjacent to the camp', () => {
    const state = purposefulState();
    state.turn = 20;
    state.barbarianCamps['camp-a-alt-4'] = { ...fixtureValue(state.barbarianCamps['camp-a-alt-4']), spawnCooldown: 1 };
    const sentry = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters); // occupies the camp tile itself
    state.units = { [sentry.id]: sentry };
    // (4,5) is the closest free neighbor by the spawn-position tie-break once (5,5) is occupied.
    state.cities.foreign = { id: 'foreign', owner: 'player', position: { q: 4, r: 5 }, hp: 30 } as never;
    owned(state.civilizations, 'player').cities = ['foreign'];
    owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE
      .filter(tech => tech.era <= 10)
      .map(tech => tech.id);
    state.barbarianCampPressure = { 'camp-a-alt-4': { armorLastObservedTurn: 20, airLastObservedTurn: 20 } };

    const result = processPurposefulBarbarians(state);

    const spawn = result.spawnedUnits.find(candidate => candidate.campId === 'camp-a-alt-4');
    expect(hexKey(spawn!.position)).not.toBe(hexKey({ q: 4, r: 5 }));
  });

  it('caps a quiet camp at ten assigned raiders without bypassing its cooldown', () => {
    const state = purposefulState();
    state.barbarianCamps['camp-a-alt-4'] = {
      ...fixtureValue(state.barbarianCamps['camp-a-alt-4']), strength: 10, spawnCooldown: 1,
    };
    const raiders = Array.from({ length: 10 }, (_, index) => {
      const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
      raider.id = `raider-${index}`;
      return raider;
    });
    state.units = Object.fromEntries(raiders.map(raider => [raider.id, raider]));

    const result = processPurposefulBarbarians(state);

    expect(result.spawnedUnits).toEqual([]);
    expect(result.updatedCamps).toContainEqual(expect.objectContaining({
      id: 'camp-a-alt-4', strength: 10, spawnCooldown: expect.any(Number),
    }));
    expect(result.updatedCamps[0]!.spawnCooldown).toBeGreaterThan(0);
  });

  it('enforces the cap per camp without suppressing another due camp', () => {
    const state = purposefulState();
    state.barbarianCamps = {
      'camp-a-alt-4': { id: 'camp-a-alt-4', position: { q: 5, r: 5 }, strength: 10, spawnCooldown: 1 },
      'camp-b': { id: 'camp-b', position: { q: 20, r: 5 }, strength: 6, spawnCooldown: 1 },
    };
    const raiders = Array.from({ length: 10 }, (_, index) => {
      const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
      raider.id = `camp-a-alt-4-raider-${index}`;
      return raider;
    });
    state.units = Object.fromEntries(raiders.map(raider => [raider.id, raider]));

    const result = processPurposefulBarbarians(state);

    expect(result.spawnedUnits.map(spawn => spawn.campId)).toEqual(['camp-b']);
    expect(result.updatedCamps.find(camp => camp.id === 'camp-a-alt-4')).toMatchObject({ strength: 10 });
  });

  it('uses the final roster band beyond its declared maximum era', () => {
    expect(getBarbarianRosterForEra(12)).toEqual({
      maxEra: 11,
      melee: ['tank', 'rifleman'],
      ranged: ['machine_gunner'],
    });
  });

  it('withdraws a surviving raider after its persisted target is removed', () => {
    const state = purposefulState();
    const raider = createUnit('warrior', 'barbarian', { q: 7, r: 5 }, state.idCounters);
    raider.id = 'raider';
    const worker = createUnit('worker', 'player', { q: 9, r: 5 }, state.idCounters);
    worker.id = 'worker';
    state.units = { raider, worker };
    owned(state.civilizations, 'player').units = [worker.id];
    const planned = processPurposefulBarbarians(state);
    delete state.units.worker;
    owned(state.civilizations, 'player').units = [];

    const result = processPurposefulBarbarians({
      ...state,
      turn: state.turn + 1,
      opponentAI: planned.opponentAI,
    });

    expect(fixtureValue(result.opponentAI.barbarianCamps['camp-a-alt-4']).phase).toBe('withdrawing');
    // Its whole movement homeward, which carries it onto the camp (#2312).
    expect(result.moveOrders).toContainEqual({
      unitId: raider.id,
      toCoord: { q: 5, r: 5 },
    });
  });

  it('attacks an undefended city normally when adjacent (garrison regression)', () => {
    const state = purposefulState();
    // Camp stays at (5,5); raider starts far enough from it that a garrison at the
    // city (far from the camp) can't be mistaken for a camp-defense threat.
    const raider = createUnit('warrior', 'barbarian', { q: 11, r: 5 }, state.idCounters);
    raider.id = 'raider';
    state.units = { raider };
    state.cities.town = {
      id: 'town', owner: 'player', position: { q: 12, r: 5 }, hp: 30,
    } as never;
    owned(state.civilizations, 'player').cities = ['town'];

    const result = processPurposefulBarbarians(state);

    expect(result.cityAttackOrders).toHaveLength(1);
    expect(result.cityAttackOrders[0]).toMatchObject({ attackerUnitId: 'raider', cityId: 'town' });
    expect(result.attackOrders).toHaveLength(0);
  });

  it('attacks the garrison unit instead of damaging the city when one is present (#522)', () => {
    const state = purposefulState();
    const raider = createUnit('warrior', 'barbarian', { q: 11, r: 5 }, state.idCounters);
    raider.id = 'raider';
    const garrison = createUnit('warrior', 'player', { q: 12, r: 5 }, state.idCounters);
    garrison.id = 'garrison';
    state.units = { raider, garrison };
    state.cities.town = {
      id: 'town', owner: 'player', position: { q: 12, r: 5 }, hp: 30, buildings: [],
    } as never;
    owned(state.civilizations, 'player').cities = ['town'];
    owned(state.civilizations, 'player').units = ['garrison'];

    const result = processPurposefulBarbarians(state);

    expect(result.cityAttackOrders).toHaveLength(0);
    expect(result.attackOrders).toHaveLength(1);
    expect(result.attackOrders[0]).toMatchObject({ attackerUnitId: 'raider', defenderUnitId: 'garrison' });
  });

  it('treats a city whose only occupants are aircraft at its airfield as undefended, as a capture does', () => {
    const state = purposefulState();
    const raider = createUnit('warrior', 'barbarian', { q: 11, r: 5 }, state.idCounters);
    raider.id = 'raider';
    const plane = { ...createUnit('biplane', 'player', { q: 12, r: 5 }, state.idCounters), id: 'plane', airBase: { kind: 'city' as const, cityId: 'town' } };
    state.units = { raider, plane };
    state.cities.town = {
      id: 'town', owner: 'player', position: { q: 12, r: 5 }, hp: 30, buildings: ['airfield'],
    } as never;
    owned(state.civilizations, 'player').cities = ['town'];
    owned(state.civilizations, 'player').units = ['plane'];

    const result = processPurposefulBarbarians(state);

    // A based aircraft is not a garrison (it never defends a city against capture either), so the
    // raider sieges the city instead of standing beside it with nothing it can attack.
    expect(hasCityGarrison(state.units, state.cities.town)).toBe(false);
    expect(result.cityAttackOrders).toHaveLength(1);
    expect(result.cityAttackOrders[0]).toMatchObject({ attackerUnitId: 'raider', cityId: 'town' });
    expect(result.attackOrders).toHaveLength(0);
  });

  it('does not let a high-era raider threaten an adjacent civilization that has not reached its roster tier', () => {
    const state = purposefulState();
    state.era = 11;
    const raider = createUnit('tank', 'barbarian', { q: 11, r: 5 }, state.idCounters);
    raider.id = 'late-raider';
    state.units = { [raider.id]: raider };
    state.cities.town = {
      id: 'town', owner: 'player', position: { q: 12, r: 5 }, hp: 30,
    } as never;
    owned(state.civilizations, 'player').cities = ['town'];
    owned(owned(state.civilizations, 'player'), 'techState').completed = [];

    const result = processPurposefulBarbarians(state);

    expect(result.attackOrders).toHaveLength(0);
    expect(result.cityAttackOrders).toHaveLength(0);
    expect(result.moveOrders).toHaveLength(0);
  });

  it('pillages a resource tile on arrival instead of leaving it untouched (#541)', () => {
    const state = purposefulState();
    const raider = createUnit('warrior', 'barbarian', { q: 7, r: 5 }, state.idCounters);
    raider.id = 'raider';
    state.units = { raider };
    owned(state, 'map').tiles['7,5'] = {
      ...draftOf(fixtureValue(state.map.tiles['7,5'])),
      resource: 'iron',
      improvement: 'mine',
      improvementTurnsLeft: 0,
      owner: 'player',
    };

    const result = processPurposefulBarbarians(state);

    expect(result.pillageOrders).toContainEqual({ unitId: 'raider', tileKey: '7,5' });
  });

  it('also queues a same-turn withdrawal move for a raider that arrives on a pre-existing (not freshly-created) plan (#541 second-pass review)', () => {
    // The first pillage-on-arrival test above accidentally avoided this: with no
    // pre-existing plan, the plan is created fresh THIS turn (createdTurn === state.turn),
    // so completedResourceRaid's `plan.createdTurn < state.turn` check is false and the
    // withdrawal transition never fires in the same call. A raider that has been walking
    // toward the tile for several turns (the realistic case) arrives with an
    // ALREADY-EXISTING plan, so completedResourceRaid IS true this turn, the plan flips to
    // 'withdrawing', and the same unit gets a moveOrder queued in the very same call that
    // queued its pillageOrder — turn-manager.ts must apply pillage before move, or the
    // raider steps off the tile before applyPillageToState ever runs.
    const state = purposefulState();
    const raider = createUnit('warrior', 'barbarian', { q: 7, r: 5 }, state.idCounters);
    raider.id = 'raider';
    state.units = { raider };
    owned(state, 'map').tiles['7,5'] = {
      ...draftOf(fixtureValue(state.map.tiles['7,5'])),
      resource: 'iron',
      improvement: 'mine',
      improvementTurnsLeft: 0,
      owner: 'player',
    };
    state.opponentAI = {
      barbarianCamps: {
        'camp-a-alt-4': {
          objective: 'raid',
          target: { kind: 'resource', resource: 'iron', position: { q: 7, r: 5 } },
          phase: 'raiding',
          commitment: 1,
          createdTurn: state.turn - 3,
          lastProgressTurn: state.turn - 1,
          expiresAfterTurn: state.turn + 10,
          assignedUnitIds: ['raider'],
        },
      },
      barbarianHomeCampByUnitId: { raider: 'camp-a-alt-4' },
      pressureByCiv: {},
    } as never;

    const result = processPurposefulBarbarians(state);

    expect(result.pillageOrders).toContainEqual({ unitId: 'raider', tileKey: '7,5' });
    expect(result.moveOrders.some(order => order.unitId === 'raider')).toBe(true);
    expect(result.opponentAI.barbarianCamps['camp-a-alt-4']).toMatchObject({ phase: 'withdrawing' });
  });

  it('pillages the tile even though a same-turn withdrawal move is also queued, because pillage applies first (#541 second-pass review)', () => {
    // Proves the actual fix at the level turn-manager.ts consumes these orders: applying
    // the queued pillageOrder before the queued moveOrder still burns the tile (and the
    // subsequent move — now blocked by 0 movementPointsLeft — correctly fails validation
    // instead of silently relocating the "arrived" raider first).
    const state = purposefulState();
    const raider = createUnit('warrior', 'barbarian', { q: 7, r: 5 }, state.idCounters);
    raider.id = 'raider';
    state.units = { raider };
    owned(state, 'map').tiles['7,5'] = {
      ...draftOf(fixtureValue(state.map.tiles['7,5'])),
      resource: 'iron',
      improvement: 'mine',
      improvementTurnsLeft: 0,
      owner: 'player',
    };
    state.opponentAI = {
      barbarianCamps: {
        'camp-a-alt-4': {
          objective: 'raid',
          target: { kind: 'resource', resource: 'iron', position: { q: 7, r: 5 } },
          phase: 'raiding',
          commitment: 1,
          createdTurn: state.turn - 3,
          lastProgressTurn: state.turn - 1,
          expiresAfterTurn: state.turn + 10,
          assignedUnitIds: ['raider'],
        },
      },
      barbarianHomeCampByUnitId: { raider: 'camp-a-alt-4' },
      pressureByCiv: {},
    } as never;

    const result = processPurposefulBarbarians(state);
    const pillageOrder = result.pillageOrders.find(order => order.unitId === 'raider')!;
    const moveOrder = result.moveOrders.find(order => order.unitId === 'raider')!;

    // Simulate turn-manager.ts's fixed order: pillage first, then attempt the move.
    const pillaged = applyPillageToState(state, pillageOrder.unitId);
    expect(pillaged.ok).toBe(true);
    expect(fixtureValue(pillaged.state.map.tiles['7,5']).improvement).toBe('none');
    expect(fixtureValue(pillaged.state.units.raider).movementPointsLeft).toBe(0);

    const moveResult = executeUnitMove(pillaged.state, moveOrder.unitId, moveOrder.toCoord, { actor: 'world' });
    expect(moveResult.ok).toBe(false);
    expect(fixtureValue(pillaged.state.units.raider).position).toEqual({ q: 7, r: 5 });
  });

  it('prioritizes a resource-raid target over a unit-raid target on veteran (multiplier > 1) (#541)', () => {
    const state = purposefulState();
    state.opponentChallenge = 'veteran';
    const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
    raider.id = 'raider';
    const worker = createUnit('worker', 'player', { q: 6, r: 5 }, state.idCounters);
    worker.id = 'worker';
    state.units = { raider, worker };
    owned(state.civilizations, 'player').units = ['worker'];
    owned(state, 'map').tiles['8,5'] = {
      ...draftOf(fixtureValue(state.map.tiles['8,5'])),
      resource: 'iron', improvement: 'mine', improvementTurnsLeft: 0, owner: 'player',
    };

    const result = processPurposefulBarbarians(state);

    expect(result.opponentAI.barbarianCamps['camp-a-alt-4']).toMatchObject({
      target: { kind: 'resource' },
    });
  });

  it('prioritizes a unit-raid target over a resource-raid target on explorer (multiplier <= 1) (#541)', () => {
    const state = purposefulState();
    state.opponentChallenge = 'explorer';
    const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
    raider.id = 'raider';
    const worker = createUnit('worker', 'player', { q: 6, r: 5 }, state.idCounters);
    worker.id = 'worker';
    state.units = { raider, worker };
    owned(state.civilizations, 'player').units = ['worker'];
    owned(state, 'map').tiles['8,5'] = {
      ...draftOf(fixtureValue(state.map.tiles['8,5'])),
      resource: 'iron', improvement: 'mine', improvementTurnsLeft: 0, owner: 'player',
    };

    const result = processPurposefulBarbarians(state);

    expect(result.opponentAI.barbarianCamps['camp-a-alt-4']).toMatchObject({
      target: { kind: 'unit', id: 'worker' },
    });
  });

  // #1089: archetype-specific integration tests. Reuses purposefulState()'s fixed gameId
  // ('purposeful-barbarians') and searches a small set of candidate camp ids for one that
  // resolves to the archetype under test, rather than hardcoding a magic id string that would
  // silently break if resolveBarbarianArchetype's derivation ever changes.
  function findCampIdForArchetype(state: ReturnType<typeof purposefulState>, archetype: BarbarianArchetype): string {
    for (let i = 0; i < 50; i++) {
      const candidate = `camp-search-${i}`;
      if (resolveBarbarianArchetype(state, candidate) === archetype) return candidate;
    }
    throw new Error(`no camp id resolved to ${archetype} within search bound`);
  }

  function campWithArchetype(archetype: BarbarianArchetype) {
    const state = purposefulState();
    const campId = findCampIdForArchetype(state, archetype);
    state.barbarianCamps = {
      [campId]: { id: campId, position: { q: 5, r: 5 }, strength: 6, spawnCooldown: 4 },
    };
    return { state, campId };
  }

  describe('#1089 archetype-specific behavior', () => {
    it('predator hunts a wounded isolated unit that raider/warlord would not target via the hunt path', () => {
      const { state, campId } = campWithArchetype('predator');
      // Placed outside BARBARIAN_DEFENSE_RADIUS (4) but inside BARBARIAN_SENSE_RADIUS (7) --
      // any hostile unit within the defense radius triggers the universal camp-defense
      // override regardless of archetype (by design), so this test must place its target
      // beyond that radius to actually exercise predator's own hunt-selection path.
      const wounded = createUnit('warrior', 'player', { q: 11, r: 5 }, state.idCounters);
      wounded.id = 'wounded-isolated';
      wounded.health = 30;
      state.units = { [wounded.id]: wounded };
      owned(state.civilizations, 'player').units = [wounded.id];

      const result = processPurposefulBarbarians(state);

      expect(result.opponentAI.barbarianCamps[campId]).toMatchObject({
        target: { kind: 'unit', id: 'wounded-isolated' },
        reasonCodes: ['predator-hunt'],
      });
    });

    it('predator never targets a raidable city, even when nothing else is sensed', () => {
      const { state, campId } = campWithArchetype('predator');
      state.cities.town = { id: 'town', owner: 'player', position: { q: 6, r: 5 }, hp: 10 } as never;
      owned(state.civilizations, 'player').cities = ['town'];

      const result = processPurposefulBarbarians(state);

      expect(fixtureValue(result.opponentAI.barbarianCamps[campId]).target.kind).not.toBe('city');
    });

    it('raider (not predator) does target a weak nearby city when nothing else is sensed', () => {
      const { state, campId } = campWithArchetype('raider');
      state.cities.town = { id: 'town', owner: 'player', position: { q: 6, r: 5 }, hp: 10 } as never;
      owned(state.civilizations, 'player').cities = ['town'];

      const result = processPurposefulBarbarians(state);

      expect(result.opponentAI.barbarianCamps[campId]).toMatchObject({ target: { kind: 'city', id: 'town' } });
    });

    it('warlord under its mobilization threshold sets phase=mobilizing and does not move its single assigned unit toward the city', () => {
      const { state, campId } = campWithArchetype('warlord');
      const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
      raider.id = 'lone-warlord-unit';
      state.units = { [raider.id]: raider };
      state.cities.town = { id: 'town', owner: 'player', position: { q: 6, r: 5 }, hp: 10 } as never;
      owned(state.civilizations, 'player').cities = ['town'];

      const result = processPurposefulBarbarians(state);

      expect(result.opponentAI.barbarianCamps[campId]).toMatchObject({
        phase: 'mobilizing',
        reasonCodes: ['warlord-mobilizing'],
        target: { kind: 'city', id: 'town' },
      });
      expect(result.moveOrders.some(order => order.unitId === raider.id)).toBe(false);
    });

    it('warlord at/above its mobilization threshold advances toward the city', () => {
      const { state, campId } = campWithArchetype('warlord');
      const units: Record<string, ReturnType<typeof createUnit>> = {};
      for (let i = 0; i < 4; i++) {
        const raider = createUnit('warrior', 'barbarian', { q: 5 + (i % 2), r: 5 }, state.idCounters);
        raider.id = `warlord-force-${i}`;
        units[raider.id] = raider;
      }
      state.units = units;
      state.cities.town = { id: 'town', owner: 'player', position: { q: 9, r: 5 }, hp: 10 } as never;
      owned(state.civilizations, 'player').cities = ['town'];

      const result = processPurposefulBarbarians(state);

      expect(result.opponentAI.barbarianCamps[campId]).toMatchObject({
        phase: 'advancing',
        target: { kind: 'city', id: 'town' },
      });
      expect(result.moveOrders.some(order => Object.keys(units).includes(order.unitId))).toBe(true);
    });

    it('discards a stale city-raid plan a since-resolved Predator camp inherited from a pre-#1089 save instead of retaining it', () => {
      const { state, campId } = campWithArchetype('predator');
      const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
      raider.id = 'predator-legacy-unit';
      state.units = { [raider.id]: raider };
      state.cities.town = { id: 'town', owner: 'player', position: { q: 6, r: 5 }, hp: 10 } as never;
      owned(state.civilizations, 'player').cities = ['town'];
      // A city-raid plan this exact camp could never have created post-#1089 (predator
      // avoidsCities), simulating a plan inherited from a pre-#1089 save.
      state.opponentAI = {
        barbarianCamps: {
          [campId]: {
            id: `plan:${campId}`, actorId: campId, objective: 'raid',
            target: { kind: 'city', id: 'town', lastKnownPosition: { q: 6, r: 5 } },
            theaterId: `camp:${campId}`, phase: 'advancing', reasonCodes: ['nearby-opportunity'],
            commitment: 0.7, createdTurn: state.turn - 1, reconsiderAfterTurn: state.turn + 5,
            expiresAfterTurn: state.turn + 8, lastProgressTurn: state.turn - 1,
            assignedUnitIds: [raider.id],
          },
        },
        barbarianHomeCampByUnitId: { [raider.id]: campId },
      } as never;

      const result = processPurposefulBarbarians(state);

      expect(fixtureValue(result.opponentAI.barbarianCamps[campId]).target.kind).not.toBe('city');
    });

    it('every archetype defends the camp identically when threatened (universal camp-defense invariant)', () => {
      const results = (['raider', 'predator', 'warlord'] as const).map(archetype => {
        const { state, campId } = campWithArchetype(archetype);
        const threat = createUnit('warrior', 'player', { q: 6, r: 5 }, state.idCounters);
        threat.id = 'threat';
        state.units = { [threat.id]: threat };
        owned(state.civilizations, 'player').units = ['threat'];
        const result = processPurposefulBarbarians(state);
        return { objective: fixtureValue(result.opponentAI.barbarianCamps[campId]).objective, reasonCodes: fixtureValue(result.opponentAI.barbarianCamps[campId]).reasonCodes };
      });
      for (const result of results) {
        expect(result).toEqual({ objective: 'defend', reasonCodes: ['camp-defense'] });
      }
    });

    it('raider enters a recovery cooldown after fully returning from a completed raid, and does not immediately re-raid', () => {
      const { state, campId } = campWithArchetype('raider');
      const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
      raider.id = 'returning-raider';
      state.units = { [raider.id]: raider };
      // Sensed raidable worker so a fresh raid WOULD otherwise be selected.
      const worker = createUnit('worker', 'player', { q: 6, r: 5 }, state.idCounters);
      worker.id = 'available-worker';
      state.units[worker.id] = worker;
      owned(state.civilizations, 'player').units = [worker.id];
      state.opponentAI = {
        barbarianCamps: {
          [campId]: {
            id: `plan:${campId}`, actorId: campId, objective: 'raid',
            target: { kind: 'unit', id: 'already-gone', lastKnownPosition: { q: 5, r: 5 } },
            theaterId: `camp:${campId}`, phase: 'withdrawing', reasonCodes: ['opportunistic-raid'],
            commitment: 0.7, createdTurn: state.turn - 2, reconsiderAfterTurn: state.turn + 2,
            expiresAfterTurn: state.turn + 6, lastProgressTurn: state.turn - 1,
            assignedUnitIds: [raider.id],
          },
        },
        barbarianHomeCampByUnitId: { [raider.id]: campId },
      } as never;

      const result = processPurposefulBarbarians(state);

      expect(result.opponentAI.barbarianCamps[campId]).toMatchObject({
        target: { kind: 'region' },
        reasonCodes: ['homeland-secure'],
      });
      expect(fixtureValue(result.opponentAI.barbarianCamps[campId]).reconsiderAfterTurn).toBeGreaterThan(state.turn);
    });

    it('hidden information: an enemy unit outside the camp sensing radius does not change the plan (positive control: inside radius does)', () => {
      const { state: outsideState, campId } = campWithArchetype('predator');
      const farAway = createUnit('warrior', 'player', { q: 25, r: 25 }, outsideState.idCounters);
      farAway.id = 'far-away-wounded';
      farAway.health = 10;
      outsideState.units = { [farAway.id]: farAway };
      owned(outsideState.civilizations, 'player').units = [farAway.id];
      const baselineResult = processPurposefulBarbarians({ ...outsideState, units: {} });
      const withFarUnitResult = processPurposefulBarbarians(outsideState);
      expect(withFarUnitResult.opponentAI.barbarianCamps[campId]).toEqual(baselineResult.opponentAI.barbarianCamps[campId]);

      // Positive control: the identical wounded unit INSIDE sensing range (but outside the
      // camp-defense radius, so this exercises predator's hunt path specifically, not the
      // universal camp-defense override) does change the plan.
      const { state: insideState, campId: insideCampId } = campWithArchetype('predator');
      const nearby = createUnit('warrior', 'player', { q: 11, r: 5 }, insideState.idCounters);
      nearby.id = 'near-wounded';
      nearby.health = 10;
      insideState.units = { [nearby.id]: nearby };
      owned(insideState.civilizations, 'player').units = [nearby.id];
      const withNearUnitResult = processPurposefulBarbarians(insideState);
      expect(withNearUnitResult.opponentAI.barbarianCamps[insideCampId]).toMatchObject({
        target: { kind: 'unit', id: 'near-wounded' },
        reasonCodes: ['predator-hunt'],
      });
    });

    it('archetype and plan survive a save/reload boundary (an equivalent rebuilt state resolves identically)', () => {
      const { state, campId } = campWithArchetype('raider');
      const worker = createUnit('worker', 'player', { q: 6, r: 5 }, state.idCounters);
      worker.id = 'reload-worker';
      state.units = { [worker.id]: worker };
      owned(state.civilizations, 'player').units = [worker.id];

      const before = processPurposefulBarbarians(state);
      const reloadedState = JSON.parse(JSON.stringify({ ...state, opponentAI: before.opponentAI, barbarianCamps: Object.fromEntries(before.updatedCamps.map(c => [c.id, c])) }));
      const after = processPurposefulBarbarians(reloadedState);

      expect(resolveBarbarianArchetype(reloadedState, campId)).toBe(resolveBarbarianArchetype(state, campId));
      expect(fixtureValue(after.opponentAI.barbarianCamps[campId]).reasonCodes).toEqual(fixtureValue(before.opponentAI.barbarianCamps[campId]).reasonCodes);
    });

    it('#1956: routes purposeful barbarians around a mountain wall instead of stalling greedily', () => {
      const { state } = campWithArchetype('raider');
      const raider = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
      raider.id = 'detour-raider';
      const worker = createUnit('worker', 'player', { q: 8, r: 5 }, state.idCounters);
      worker.id = 'detour-worker';
      state.units = { [raider.id]: raider, [worker.id]: worker };
      owned(state.civilizations, 'player').units = [worker.id];
      // Block both strictly closer neighbors of (5,5) toward (8,5) with mountains
      owned(state, 'map').tiles['6,5'] = { ...draftOf(state.map.tiles['6,5']!), terrain: 'mountain' };
      owned(state, 'map').tiles['6,4'] = { ...draftOf(state.map.tiles['6,4']!), terrain: 'mountain' };

      const result = processPurposefulBarbarians(state);
      const move = result.moveOrders.find(order => order.unitId === raider.id);
      expect(`${move!.toCoord.q},${move!.toCoord.r}`).not.toBe('6,5');
      expect(`${move!.toCoord.q},${move!.toCoord.r}`).not.toBe('6,4');
    });
  });
});

describe('barbarian camp evolution', () => {
  it('leaves the garrison of a nearby surviving camp barbarian when another camp evolves (#1698)', () => {
    const state = createSmallGameBoard({ seed: 'evolve-nearby-camp' });
    const evolving = { id: 'camp-evolve', position: { q: 15, r: 15 }, strength: 8, spawnCooldown: 2 };
    const surviving = { id: 'camp-survive', position: { q: 18, r: 15 }, strength: 5, spawnCooldown: 2, resurgent: true };
    state.barbarianCamps = { [evolving.id]: evolving, [surviving.id]: surviving };
    fixtureValue(owned(state, 'map').tiles[hexKey(evolving.position)]).terrain = 'grassland';
    fixtureValue(owned(state, 'map').tiles[hexKey(surviving.position)]).terrain = 'grassland';
    state.cities = {};
    state.minorCivs = {};
    for (const civ of ownedAll(state.civilizations)) {
      civ.cities = [];
      civ.units = [];
    }
    const evolvingGarrison = createUnit('warrior', 'barbarian', evolving.position, state.idCounters);
    const survivingGarrison = createUnit('warrior', 'barbarian', surviving.position, state.idCounters);
    state.units = { [evolvingGarrison.id]: evolvingGarrison, [survivingGarrison.id]: survivingGarrison };
    assertNoIllegalBlockingOccupancy(state);

    // A phase works on the round's own copy (the prelude makes it), so it is handed one here too (#1934).
    const next = minorCivsPhase.run(structuredClone(state), createRoundPhaseContext(state, new EventBus()));

    expect(next.barbarianCamps[evolving.id]).toBeUndefined();
    expect(next.barbarianCamps[surviving.id]).toEqual(surviving);
    expect(fixtureValue(next.units[survivingGarrison.id]).owner).toBe('barbarian');
    const [cityState] = Object.values(next.minorCivs);
    expect(fixtureValue(next.units[evolvingGarrison.id]).owner).toBe(fixtureValue(cityState).id);
    expect(fixtureValue(cityState).units).toContain(evolvingGarrison.id);
    expect(fixtureValue(cityState).units).not.toContain(survivingGarrison.id);
    assertNoIllegalBlockingOccupancy(next);
  });

  it('an evolved camp leaves a valid world: its raiders leave the barbarian AI and its city claims its land', () => {
    const state = createSmallGameBoard({ seed: 'evolve-probe' });
    // Wrap-aware distances: the map wraps, and camp evolution measures across the seam.
    const far = Object.values(state.map.tiles).find(tile => (tile.terrain === 'grassland' || tile.terrain === 'plains') && tile.owner === null
      && Object.values(state.cities).every(city => mapDistance(state.map, city.position, tile.coord) >= 8)
      && Object.values(state.units).every(unit => mapDistance(state.map, unit.position, tile.coord) >= 7))!;
    state.barbarianCamps = { 'camp-evolve': { id: 'camp-evolve', position: far.coord, strength: 8, spawnCooldown: 2 } };
    const raider = createUnit('warrior', 'barbarian', far.coord, state.idCounters);
    state.units[raider.id] = raider;
    ownedOpponentAI(state).barbarianHomeCampByUnitId[raider.id] = 'camp-evolve';

    const next = minorCivsPhase.run(structuredClone(state), createRoundPhaseContext(state, new EventBus()));

    const cityState = Object.values(next.minorCivs).find(mc => mc.units.includes(raider.id))!;
    // A raider that became a city-state soldier is not left on the barbarian AI's books.
    expect(next.opponentAI!.barbarianHomeCampByUnitId[raider.id]).toBeUndefined();
    // The new city's territory is its own straight away, so it can work it.
    const city = next.cities[cityState.cityId];
    expect(fixtureValue(city).ownedTiles.length).toBeGreaterThan(0);
    for (const coord of fixtureValue(city).ownedTiles) expect(next.map.tiles[hexKey(coord)]?.owner).toBe(cityState.id);
    assertSaveStateInvariants(next, 'after the camp evolved');
  });

  it('evolves camp at strength 8+', () => {
    const state = createSmallGameBoard({ seed: 'evolve-test' });
    // A camp within 6 tiles of a city or a waiting settler never evolves.
    state.units = {};
    state.cities = {};
    // Clear existing camps so only our test camp is checked
    state.barbarianCamps = {};
    state.barbarianCamps['camp-evolve'] = {
      id: 'camp-evolve',
      position: { q: 25, r: 25 },
      strength: 8,
      spawnCooldown: 0,
    };

    const result = checkCampEvolution(state, 50);
    expect(result?.removeCampId).toBe('camp-evolve');
    expect(MINOR_CIV_DEFINITIONS.map(definition => definition.id)).toContain(result?.newMinorCiv.definitionId);
  });

  it('starts an evolved minor civilization at the local pressure tier rather than distant World Age', () => {
    const state = createSmallGameBoard({ seed: 'evolve-local-era' });
    state.era = 12;
    state.units = {};
    state.cities = {};
    owned(state.civilizations, 'player').cities = [];
    state.barbarianCamps = {
      'camp-evolve': {
        id: 'camp-evolve',
        position: { q: 25, r: 25 },
        strength: 8,
        spawnCooldown: 0,
      },
    };

    const result = checkCampEvolution(state, 50);

    expect(result?.newMinorCiv.lastEraUpgrade).toBe(1);
  });

  it('stamps an evolved minor civilization with the evolution turn as foundedTurn (#497)', () => {
    const state = createSmallGameBoard({ seed: 'evolve-founded-turn' });
    state.units = {};
    state.cities = {};
    owned(state.civilizations, 'player').cities = [];
    state.barbarianCamps = {
      'camp-evolve': { id: 'camp-evolve', position: { q: 25, r: 25 }, strength: 8, spawnCooldown: 0 },
    };

    const result = checkCampEvolution(state, 87);

    expect(result?.newMinorCiv.foundedTurn).toBe(87);
  });

  it('does not evolve camp below strength 8', () => {
    const state = createSmallGameBoard({ seed: 'no-evolve' });
    // Clear all existing camps so only the weak one is checked
    state.barbarianCamps = {};
    state.barbarianCamps['camp-weak'] = {
      id: 'camp-weak',
      position: { q: 25, r: 25 },
      strength: 5,
      spawnCooldown: 0,
    };

    const result = checkCampEvolution(state, 10);
    expect(result).toBeNull();
  });

  it('does not evolve if too close to existing city', () => {
    const state = createSmallGameBoard({ seed: 'evolve-dist' });
    // Clear all existing camps
    state.barbarianCamps = {};
    const settler = Object.values(state.units).find(u => u.type === 'settler')!;
    state.barbarianCamps['camp-close'] = {
      id: 'camp-close',
      position: settler.position,
      strength: 10,
      spawnCooldown: 0,
    };

    const result = checkCampEvolution(state, 10);
    expect(result).toBeNull();
  });

  it('does not evolve a camp that is only far from a city by raw distance, adjacent across the wrap seam (issue #520)', () => {
    const state = createSmallGameBoard({ seed: 'evolve-wrap' });
    owned(state, 'map').wrapsHorizontally = true;
    const width = state.map.width;
    state.units = {};
    state.cities = { 'city-wrap': { id: 'city-wrap', position: { q: 0, r: 5 } } as never };
    state.barbarianCamps = {};
    state.barbarianCamps['camp-wrap'] = {
      id: 'camp-wrap',
      position: { q: width - 1, r: 5 },
      strength: 10,
      spawnCooldown: 0,
    };

    const result = checkCampEvolution(state, 10);

    expect(result).toBeNull();
  });

  it('respects max minor civ cap (all 12 defs used)', () => {
    const state = createSmallGameBoard({ seed: 'evolve-cap' });
    // Fill up all 12 definition slots
    for (const def of MINOR_CIV_DEFINITIONS) {
      const fakeId = `mc-${def.id}`;
      state.minorCivs[fakeId] = {
        id: fakeId, definitionId: def.id, cityId: '', units: [],
        diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: [] },
        activeQuests: {}, isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
      } as any;
    }

    state.barbarianCamps['camp-max'] = {
      id: 'camp-max',
      position: { q: 25, r: 25 },
      strength: 10,
      spawnCooldown: 0,
    };

    const result = checkCampEvolution(state, 10);
    expect(result).toBeNull();
  });
});

describe('barbarian camp evolution — definition reservation (#1647)', () => {
  const DEFINITION_INDEX = new Map(MINOR_CIV_DEFINITIONS.map((definition, index) => [definition.id, index]));

  function definitionIndex(id: string): number {
    return DEFINITION_INDEX.get(id) ?? -1;
  }

  function findEligibleCampPosition(state: WorkingState): HexCoord {
    const cityPositions = Object.values(state.cities).map(city => city.position);
    const settlerPositions = Object.values(state.units).filter(unit => unit.type === 'settler').map(unit => unit.position);
    const tile = Object.values(state.map.tiles).find(({ coord }) =>
      cityPositions.every(position => mapDistance(state.map, coord, position) >= 6)
      && settlerPositions.every(position => mapDistance(state.map, coord, position) >= 6));
    if (!tile) throw new Error('fixture: no camp position is far enough from every city and settler');
    return tile.coord;
  }

  /** A real city-state conquered through the canonical path, with only its definition still represented before it. */
  function conqueredStateWithEarlierDefinitionsReserved(seed: string) {
    const state = createSmallGameBoard({ seed: seed });
    const placed = Object.values(state.minorCivs)
      .map(minorCiv => ({ minorCiv, index: definitionIndex(minorCiv.definitionId) }))
      .filter(({ index }) => index >= 0 && index < MINOR_CIV_DEFINITIONS.length - 1)
      .sort((left, right) => left.index - right.index);
    if (placed.length === 0) throw new Error('fixture: no city-state definition below the last slot was placed');

    const target = fixtureValue(placed[0]).minorCiv;
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [target.id];
    const conquest = conquestMinorCiv(state, target.id, 'player');
    if (!conquest.conquered) throw new Error('fixture: canonical conquest failed');

    const conqueredState = workingStateOf(conquest.state);
    const historical = conqueredState.minorCivs[target.id]!;
    const conqueredIndex = definitionIndex(historical.definitionId);

    // Only the conquered record is real. Every earlier definition is a graduated historical record, which the old
    // "living or graduated" reservation already counted, so it cannot mask the conquered definition's collision.
    conqueredState.minorCivs = { [target.id]: historical };
    for (const definition of MINOR_CIV_DEFINITIONS.slice(0, conqueredIndex)) {
      conqueredState.minorCivs[`mc-${definition.id}`] = {
        ...structuredClone(historical),
        id: `mc-${definition.id}`,
        definitionId: definition.id,
        cityId: `retired-city-${definition.id}`,
        units: [],
        activeQuests: {},
        chainStatusByCiv: {},
        questCooldownUntilByCiv: {},
        lastNotifiedStatusByCiv: {},
        regionalGrievanceByCiv: {},
        economy: undefined,
        isDestroyed: true,
        graduation: { turn: 1, civId: `grad-${definition.id}` },
        foundedTurn: 1,
      };
    }

    conqueredState.barbarianCamps = {
      camp: { id: 'camp', position: findEligibleCampPosition(conqueredState), strength: 10, spawnCooldown: 0 } as BarbarianCamp,
    };
    return { state: conqueredState, conqueredId: target.id, historical };
  }

  function emptyStateWithTemplate(seed: string) {
    const state = createSmallGameBoard({ seed: seed });
    const template = structuredClone(Object.values(state.minorCivs)[0]!);
    state.minorCivs = {};
    state.cities = {};
    state.units = {};
    for (const civ of ownedAll(state.civilizations)) civ.cities = [];
    state.barbarianCamps = {};
    return { state, template };
  }

  function historicalRecord(template: MinorCivState, definitionId: string, destroyed: boolean): MinorCivState {
    return {
      ...structuredClone(template),
      id: `mc-${definitionId}`,
      definitionId,
      cityId: `retired-city-${definitionId}`,
      units: [],
      activeQuests: {},
      chainStatusByCiv: {},
      questCooldownUntilByCiv: {},
      lastNotifiedStatusByCiv: {},
      regionalGrievanceByCiv: {},
      economy: undefined,
      isDestroyed: destroyed,
      graduation: undefined,
      foundedTurn: 1,
    };
  }

  function oneEligibleCamp(): Record<string, BarbarianCamp> {
    return { camp: { id: 'camp', position: { q: 15, r: 15 }, strength: 10, spawnCooldown: 0 } as BarbarianCamp };
  }

  it('cannot reuse a conquered city-state definition or overwrite its record', () => {
    const { state, conqueredId, historical } = conqueredStateWithEarlierDefinitionsReserved('evolve-conquered-def');
    const before = structuredClone(state.minorCivs[conqueredId]!);

    const result = checkCampEvolution(state, state.turn);

    expect(result!.newMinorCiv.id).not.toBe(conqueredId);
    expect(result!.newMinorCiv.definitionId).not.toBe(historical.definitionId);
    expect(state.minorCivs[conqueredId]).toEqual(before);
    expect(state.cities[historical.cityId]!.owner).toBe('player');
    expect(fixtureValue(state.civilizations.player).cities).toContain(historical.cityId);
  });

  it('lets the real round phase evolve a camp without touching the conquered record, its city or its units', () => {
    const { state, conqueredId, historical } = conqueredStateWithEarlierDefinitionsReserved('evolve-conquered-round-phase');
    const before = structuredClone(state.minorCivs[conqueredId]!);
    const cityOwner = state.cities[historical.cityId]!.owner;
    const unitIds = Object.keys(state.units).sort();

    const next = minorCivsPhase.run(structuredClone(state), createRoundPhaseContext(state, new EventBus()));

    expect(next.minorCivs[conqueredId]).toEqual(before);
    expect(next.minorCivs[conqueredId]!.id).toBe(conqueredId);
    expect(next.minorCivs[conqueredId]!.units).toEqual([]);
    expect(next.cities[historical.cityId]!.owner).toBe(cityOwner);
    expect(fixtureValue(next.civilizations.player).cities.filter(id => id === historical.cityId)).toHaveLength(1);
    expect(Object.values(next.minorCivs).filter(minorCiv => minorCiv.definitionId === historical.definitionId)).toHaveLength(1);
    expect(Object.keys(next.minorCivs)).toHaveLength(Object.keys(state.minorCivs).length + 1);
    const rosters = Object.values(next.minorCivs).flatMap(minorCiv => minorCiv.units);
    expect(new Set(rosters).size).toBe(rosters.length);
    for (const unitId of unitIds) expect(next.units[unitId]?.id).toBe(unitId);
  });

  it('keeps every living city-state definition reserved', () => {
    const { state, template } = emptyStateWithTemplate('evolve-active-definitions');
    const availableId = 'delphi';
    for (const definition of MINOR_CIV_DEFINITIONS) {
      if (definition.id === availableId) continue;
      state.minorCivs[`mc-${definition.id}`] = historicalRecord(template, definition.id, false);
    }
    state.barbarianCamps = oneEligibleCamp();

    const result = checkCampEvolution(state, 10);

    expect(result?.newMinorCiv.definitionId).toBe(availableId);
  });

  it('uses a genuinely unused definition when one remains', () => {
    const { state, conqueredId, historical } = conqueredStateWithEarlierDefinitionsReserved('evolve-unused-definition');
    const usedDefinitionIds = new Set(Object.values(state.minorCivs).map(minorCiv => minorCiv.definitionId));

    const result = checkCampEvolution(state, state.turn);

    expect(result!.newMinorCiv.definitionId).not.toBe(historical.definitionId);
    expect(usedDefinitionIds.has(result!.newMinorCiv.definitionId)).toBe(false);
    expect(result!.newMinorCiv.id).not.toBe(conqueredId);
  });

  it('does not evolve or disturb state when every definition has a record', () => {
    const { state, template } = emptyStateWithTemplate('evolve-definitions-exhausted');
    for (const definition of MINOR_CIV_DEFINITIONS) {
      state.minorCivs[`mc-${definition.id}`] = historicalRecord(template, definition.id, true);
    }
    state.barbarianCamps = oneEligibleCamp();
    const before = structuredClone(state);

    expect(checkCampEvolution(state, 10)).toBeNull();
    expect(state).toEqual(before);
    expect(Object.keys(state.barbarianCamps)).toContain('camp');
  });

  it('publishes economy and league grace before an evolved camp can be saved', () => {
    const { state } = emptyStateWithTemplate('evolve-save-boundary');
    state.barbarianCamps = oneEligibleCamp();
    const bus = new EventBus();
    const evolved: string[] = [];
    bus.on('minor-civ:evolved', event => evolved.push(event.minorCivId));
    const next = minorCivsPhase.run(structuredClone(state), createRoundPhaseContext(state, bus));
    expect(evolved).toHaveLength(1);
    const id = evolved[0];
    const completed = { ...next, turn: next.turn + 1 };
    const loaded = normalizeLoadedStateForTest(JSON.parse(JSON.stringify(completed)));
    expect(fixtureValue(fixtureValue(completed.minorCivs[fixtureValue(id)]).economy)).toEqual(fixtureValue(loaded.minorCivs[fixtureValue(id)]).economy);
    expect(completed.minorCivLeagues?.eligibleAfterTurnByMinorCiv[fixtureValue(id)]).toBeGreaterThan(completed.turn);
    expect(completed.minorCivLeagues?.eligibleAfterTurnByMinorCiv[fixtureValue(id)])
      .toBe(loaded.minorCivLeagues?.eligibleAfterTurnByMinorCiv[fixtureValue(id)]);
  });

  it('takes the camp\'s pressure record away with the camp, so a save made then reloads unchanged', () => {
    // lh-late-era-hotseat: camp-8 became a city-state and its record stayed until a load dropped it.
    const { state } = emptyStateWithTemplate('evolve-camp-pressure');
    state.barbarianCamps = oneEligibleCamp();
    state.barbarianCampPressure = { camp: { armorLastObservedTurn: state.turn } };

    const next = minorCivsPhase.run(state, createRoundPhaseContext(state, new EventBus()));

    expect(next.barbarianCamps).toEqual({});
    expect(next.barbarianCampPressure).toEqual({});
  });

  it('leaves an eligible camp in place through the round phase when every definition is used', () => {
    const { state, template } = emptyStateWithTemplate('evolve-definitions-exhausted-phase');
    for (const definition of MINOR_CIV_DEFINITIONS) {
      state.minorCivs[`mc-${definition.id}`] = historicalRecord(template, definition.id, true);
    }
    state.barbarianCamps = oneEligibleCamp();
    const minorCivsBefore = structuredClone(state.minorCivs);
    const bus = new EventBus();
    const evolved: string[] = [];
    bus.on('minor-civ:evolved', event => evolved.push(event.minorCivId));

    const next = minorCivsPhase.run(structuredClone(state), createRoundPhaseContext(state, bus));

    expect(Object.keys(next.barbarianCamps)).toContain('camp');
    expect(next.minorCivs).toEqual(minorCivsBefore);
    expect(evolved).toEqual([]);
  });

  it('keeps a conquered record through save and reload, then still refuses its definition', () => {
    const { state, conqueredId, historical } = conqueredStateWithEarlierDefinitionsReserved('evolve-conquered-save');
    const before = structuredClone(state.minorCivs[conqueredId]!);

    const parsed = parseSaveFile(serializeSaveFile(state));
    if (parsed.status !== 'success') throw new Error(parsed.message);
    const reloaded = normalizeLoadedStateForTest(parsed.state);

    expect(reloaded.minorCivs[conqueredId]).toMatchObject(before);
    expect(reloaded.minorCivs[conqueredId]!.isDestroyed).toBe(true);
    expect(reloaded.minorCivs[conqueredId]!.units).toEqual([]);
    expect(reloaded.cities[historical.cityId]!.owner).toBe('player');
    const beforeEvolution = checkCampEvolution(state, state.turn);
    const afterEvolution = checkCampEvolution(reloaded, reloaded.turn);
    expect(afterEvolution!.newMinorCiv.definitionId).toBe(beforeEvolution!.newMinorCiv.definitionId);
    expect(afterEvolution?.newMinorCiv.definitionId).not.toBe(historical.definitionId);
  });

  it('does not treat a major civilization id as a minor-civ definition reservation', () => {
    const { state, template } = emptyStateWithTemplate('evolve-avalon-namespace');
    for (const definition of MINOR_CIV_DEFINITIONS) {
      if (definition.id === 'avalon') continue;
      state.minorCivs[`mc-${definition.id}`] = historicalRecord(template, definition.id, true);
    }
    state.civilizations.avalon = { ...structuredClone(fixtureValue(state.civilizations.player)), id: 'avalon', civType: 'avalon', name: 'Avalon' };
    state.barbarianCamps = oneEligibleCamp();

    const result = checkCampEvolution(state, 10);

    expect(result?.newMinorCiv.definitionId).toBe('avalon');
    expect(result?.newMinorCiv.id).toBe('mc-avalon');
  });
});

describe('processBarbarians — city targeting', () => {
  const seed = 99999;

  function flatMap(size = 16): Draft<GameMap> {
    const tiles: Record<string, any> = {};
    for (let q = 0; q < size; q++) {
      for (let r = 0; r < size; r++) {
        tiles[`${q},${r}`] = {
          coord: { q, r },
          terrain: 'plains',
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
    return { width: size, height: size, wrapsHorizontally: false, rivers: [], tiles };
  }

  it('produces a cityAttackOrders field even when no cities are provided', () => {
    const map = flatMap();
    const barb = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, mkC());
    const result = processBarbarians([], map, [], seed, [barb]);
    expect(result.cityAttackOrders).toHaveLength(0);
  });

  it('issues a city attack order when a barbarian is adjacent to an empty city', () => {
    const map = flatMap();
    const barb = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, mkC());
    const city = { id: 'city-1', position: { q: 6, r: 5 }, owner: 'civ-1' };

    const result = processBarbarians([], map, [], seed, [barb], [city]);

    expect(result.cityAttackOrders).toHaveLength(1);
    expect(fixtureValue(result.cityAttackOrders[0]).attackerUnitId).toBe(barb.id);
    expect(fixtureValue(result.cityAttackOrders[0]).cityId).toBe('city-1');
    expect(fixtureValue(result.cityAttackOrders[0]).damage).toBeGreaterThan(0);
  });

  it('prefers a player unit over an empty city when the unit is in chase range', () => {
    const map = flatMap();
    const barb = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, mkC());
    const playerUnit = createUnit('warrior', 'civ-1', { q: 6, r: 5 }, mkC());
    const city = { id: 'city-1', position: { q: 6, r: 5 }, owner: 'civ-1' };

    const result = processBarbarians([], map, [playerUnit], seed, [barb], [city]);

    expect(result.cityAttackOrders).toHaveLength(0);
    expect(result.attackOrders).toHaveLength(1);
    expect(fixtureValue(result.attackOrders[0]).attackerUnitId).toBe(barb.id);
  });

  it('moves toward an empty city when not yet adjacent', () => {
    const map = flatMap();
    const barb = createUnit('warrior', 'barbarian', { q: 0, r: 0 }, mkC());
    const city = { id: 'city-1', position: { q: 4, r: 0 }, owner: 'civ-1' };

    const result = processBarbarians([], map, [], seed, [barb], [city]);

    expect(result.cityAttackOrders).toHaveLength(0);
    expect(result.moveOrders.some(o => o.unitId === barb.id)).toBe(true);
  });
});

describe('barbarian raid pillage and withdrawal action contracts (#2251)', () => {
  it('skips pillageOrders on unpillageable resource tiles and avoids foreseeable executeUnitMove refusals during barbariansPhase', async () => {
    const { barbariansPhase } = await import('@/engine/turn/round-phases/barbarians');
    const movementModule = await import('@/domain/units/movement.commands');
    const state = createSmallGameBoard({ seed: 'barb-pillage-zero-refusal' });
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = 'plains';
      tile.elevation = 'lowland';
      tile.resource = null;
      tile.improvement = 'none';
      tile.improvementTurnsLeft = 0;
    }
    state.barbarianCamps = {
      'camp-a-alt-4': { id: 'camp-a-alt-4', position: { q: 5, r: 5 }, strength: 6, spawnCooldown: 4 },
    };
    state.units = {};
    state.cities = {};
    owned(state.civilizations, 'player').cities = [];
    owned(state.civilizations, 'player').units = [];

    const ironTile = fixtureValue(owned(state, 'map').tiles['7,5']);
    ironTile.resource = 'iron';
    ironTile.improvement = 'mine';
    ironTile.improvementTurnsLeft = 0;
    ironTile.owner = 'player';

    const raider = createUnit('warrior', 'barbarian', { q: 7, r: 5 }, state.idCounters);
    raider.id = 'raider-1';
    const secondRaider = createUnit('warrior', 'barbarian', { q: 6, r: 5 }, state.idCounters);
    secondRaider.id = 'raider-2';
    state.units = { [raider.id]: raider, [secondRaider.id]: secondRaider };
    state.opponentAI = {
      barbarianCamps: {
        'camp-a-alt-4': {
          objective: 'raid',
          target: { kind: 'resource', resource: 'iron', position: { q: 7, r: 5 } },
          phase: 'raiding',
          commitment: 1,
          createdTurn: state.turn - 2,
          lastProgressTurn: state.turn - 1,
          expiresAfterTurn: state.turn + 10,
          assignedUnitIds: ['raider-1', 'raider-2'],
        },
      },
      barbarianHomeCampByUnitId: { 'raider-1': 'camp-a-alt-4', 'raider-2': 'camp-a-alt-4' },
      pressureByCiv: {},
    } as never;

    const planned = processPurposefulBarbarians(state);
    expect(planned.pillageOrders).toEqual([{ unitId: 'raider-1', tileKey: '7,5' }]);

    // Execute the full barbariansPhase while spying on executeUnitMove: zero calls may return ok:false
    const moveSpy = vi.spyOn(movementModule, 'executeUnitMove');
    try {
      const bus = new EventBus();
      const nextState = barbariansPhase.run(structuredClone(state), createRoundPhaseContext(state, bus));
      expect(fixtureValue(nextState.map.tiles['7,5']).improvement).toBe('none');
      const refusedMoves = moveSpy.mock.results.filter(entry => entry.type === 'return' && !entry.value.ok);
      expect(refusedMoves).toHaveLength(0);

      // An arrived raider on an already-pillaged (unpillageable) resource tile emits zero futile pillageOrders
      const unpillageableState = structuredClone(state);
      fixtureValue(owned(unpillageableState, 'map').tiles['7,5']).improvement = 'none';
      expect(processPurposefulBarbarians(unpillageableState).pillageOrders).toEqual([]);
    } finally {
      moveSpy.mockRestore();
    }
  });
});

describe('#2253 decoupled Barbarian situation puzzles', () => {
  function puzzleBarbState() {
    const state = createSmallGameBoard({ seed: 'barb-puzzle-2253' });
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = 'plains';
      tile.elevation = 'lowland';
      tile.resource = null;
      tile.improvement = 'none';
      tile.improvementTurnsLeft = 0;
      tile.owner = null;
    }
    state.barbarianCamps = {
      'camp-1': { id: 'camp-1', position: { q: 4, r: 5 }, strength: 6, spawnCooldown: 4 },
    };
    state.units = {};
    state.cities = {};
    owned(state.civilizations, 'player').cities = [];
    owned(state.civilizations, 'player').units = [];
    state.opponentAI = undefined;
    return state;
  }

  it('puzzle 5 (mountain-detour raid & pillage-then-withdraw): detours around a mountain ridge, pillages an iron mine on arrival, and withdraws next turn', () => {
    let state = puzzleBarbState();
    state.opponentChallenge = 'veteran';
    // Direct tile (5,5) is an impassable mountain; raider at (4,5) must detour via r=4 or r=6 toward mine at (6,5).
    owned(state, 'map').tiles['5,5']!.terrain = 'mountain';
    owned(state, 'map').tiles['6,5'] = {
      ...draftOf(fixtureValue(state.map.tiles['6,5'])),
      resource: 'iron',
      improvement: 'mine',
      improvementTurnsLeft: 0,
      owner: 'player',
    };
    const raider = createUnit('warrior', 'barbarian', { q: 4, r: 5 }, state.idCounters);
    raider.id = 'raider-detour';
    state.units = { [raider.id]: raider };

    const turn1 = processPurposefulBarbarians(state);
    const step1 = turn1.moveOrders.find(order => order.unitId === raider.id);
    expect(step1?.unitId).toBe(raider.id);
    expect(hexKey(step1!.toCoord)).not.toBe('5,5');
    expect(state.map.tiles[hexKey(step1!.toCoord)]?.terrain).not.toBe('mountain');

    // Place raider on the target resource tile on the next turn to verify pillage-first then withdrawal transition.
    state = {
      ...state,
      turn: state.turn + 1,
      opponentAI: turn1.opponentAI,
      units: { [raider.id]: { ...raider, position: { q: 6, r: 5 }, movementPointsLeft: 2 } },
    };
    const turn2 = processPurposefulBarbarians(state);
    expect(turn2.pillageOrders).toContainEqual({ unitId: raider.id, tileKey: '6,5' });
    expect(turn2.opponentAI.barbarianCamps['camp-1']).toMatchObject({ phase: 'withdrawing' });
    const pillaged = applyPillageToState(state, raider.id);
    expect(pillaged.ok).toBe(true);
    expect(fixtureValue(pillaged.state.map.tiles['6,5']).improvement).toBe('none');
  });

  it('puzzle 6 (predator hunt target selection): prioritizes a lucrative merchant wagon over a nearer worker and never targets beyond camp sensor radius', () => {
    const state = puzzleBarbState();
    const raider = createUnit('warrior', 'barbarian', { q: 4, r: 5 }, state.idCounters);
    raider.id = 'predator-raider';
    const nearWorker = createUnit('worker', 'player', { q: 5, r: 5 }, state.idCounters);
    nearWorker.id = 'near-worker';
    const prizeWagon = createUnit('merchant_wagon', 'player', { q: 7, r: 5 }, state.idCounters);
    prizeWagon.id = 'prize-wagon';
    const outOfRangeConvoy = createUnit('freight_convoy', 'player', { q: 16, r: 5 }, state.idCounters);
    outOfRangeConvoy.id = 'out-of-range-convoy';
    state.units = {
      [raider.id]: raider,
      [nearWorker.id]: nearWorker,
      [prizeWagon.id]: prizeWagon,
      [outOfRangeConvoy.id]: outOfRangeConvoy,
    };
    owned(state.civilizations, 'player').units = [nearWorker.id, prizeWagon.id, outOfRangeConvoy.id];

    const result = processPurposefulBarbarians(state);
    expect(result.opponentAI.barbarianCamps['camp-1']).toMatchObject({
      objective: 'raid',
      target: { kind: 'unit', id: prizeWagon.id },
    });
    expect(JSON.stringify(result.opponentAI)).not.toContain(outOfRangeConvoy.id);
  });
});

describe('raiders pick prey they can march to (#2302)', () => {
  const strait = Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7].map(r => [`6,${r}`, { terrain: 'ocean' as const }]));
  // Both outside the camp's self-defence radius, so only the raid or hunt chooses between them.
  const nearAcross = { q: 10, r: 3 };
  const farAshore = { q: 0, r: 2 };

  it.each([
    ['raider', 'worker'],
    ['predator', 'warrior'],
  ] as const)('a %s goes for the prey on its own shore, not the nearer one across a strait', (archetype, prey) => {
    const seed = fixtureValue(Array.from({ length: 40 }, (_, index) => `seed-${index}`).find(candidate =>
      resolveBarbarianArchetype({ gameId: createMicroBoard({ seed: candidate }).gameId }, 'camp-1') === archetype));
    const state = createMicroBoard({
      seed, width: 14, height: 8, tiles: strait,
      civs: { player: { units: [[prey, nearAcross], [prey, farAshore]] }, 'ai-1': { units: [] } },
      camps: [{ id: 'camp-1', at: { q: 5, r: 3 } }],
      units: [{ type: 'warrior', owner: 'barbarian', at: { q: 4, r: 3 } }],
    });
    const home = fixtureValue(Object.values(state.units).find(unit => unit.owner === 'player' && unit.position.q === farAshore.q));

    const planned = processPurposefulBarbarians(state);

    expect(fixtureValue(planned.opponentAI.barbarianCamps['camp-1']).target).toMatchObject({ kind: 'unit', id: home.id });
  });

  it('destroyCamp and applyCampDestruction sanitize non-finite strength/gold and skip gold for eliminated civs', () => {
    const state = createMicroBoard({
      seed: 'camp-reward-guards', width: 10, height: 8,
      civs: { player: { units: [] }, 'ai-1': { units: [] } },
      camps: [{ id: 'camp-nan', at: { q: 3, r: 3 } }],
    });
    const camp = fixtureValue(state.barbarianCamps['camp-nan']);
    expect(destroyCamp({ ...camp, strength: Number.NaN })).toBe(15);
    expect(destroyCamp({ ...camp, strength: -5 })).toBe(15);

    const nanGoldState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: { ...fixtureValue(state.civilizations.player), gold: Number.NaN },
      },
    };
    const res = applyCampDestruction(nanGoldState, 'player', 'camp-nan', 1);
    expect(Number.isFinite(fixtureValue(res.state.civilizations.player).gold)).toBe(true);
    expect(fixtureValue(res.state.civilizations.player).gold).toBe(res.reward);

    const elimState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: { ...fixtureValue(state.civilizations.player), gold: 50, isEliminated: true },
      },
    };
    const elimRes = applyCampDestruction(elimState, 'player', 'camp-nan', 1);
    expect(fixtureValue(elimRes.state.civilizations.player).gold).toBe(50);

    const nanCampRes = processBarbarians(
      [{ id: 'camp-bad', position: { q: 2, r: 2 }, strength: Number.NaN, spawnCooldown: Number.NaN }],
      state.map,
      [],
      42,
      [{ id: 'bad-barb', type: 'warrior', owner: 'barbarian', position: { q: 2, r: 2 }, movementPointsLeft: Number.POSITIVE_INFINITY, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false }],
    );
    expect(Number.isFinite(nanCampRes.updatedCamps[0]!.strength)).toBe(true);
    expect(Number.isFinite(nanCampRes.updatedCamps[0]!.spawnCooldown)).toBe(true);
    expect(nanCampRes.moveOrders).toEqual([]);
  });

  it('ignores dead, embarked, and air-based units in legacy processBarbarians chase and attack orders', () => {
    const state = createMicroBoard({
      seed: 'barb-legacy-living-filter', width: 10, height: 8,
      civs: { player: { units: [] }, 'ai-1': { units: [] } },
    });
    const deadBarb = createUnit('warrior', 'barbarian', { q: 2, r: 2 }, state.idCounters);
    deadBarb.health = 0;
    const liveBarb = createUnit('warrior', 'barbarian', { q: 4, r: 4 }, state.idCounters);
    const deadTarget = createUnit('warrior', 'player', { q: 5, r: 4 }, state.idCounters);
    deadTarget.health = Number.NaN;
    const embarkedTarget = createUnit('warrior', 'player', { q: 4, r: 5 }, state.idCounters);
    embarkedTarget.transportId = 'ship-1';
    const airBasedTarget = createUnit('warrior', 'player', { q: 3, r: 4 }, state.idCounters);
    airBasedTarget.airBase = { kind: 'city', cityId: 'c-1' };

    const res = processBarbarians([], state.map, [deadTarget, embarkedTarget, airBasedTarget], 7, [deadBarb, liveBarb]);
    expect(res.attackOrders).toEqual([]);
    expect(res.moveOrders.some(o => o.unitId === deadBarb.id)).toBe(false);
  });

  it('ignores dead and air-based units in processPurposefulBarbarians', () => {
    const state = createMicroBoard({
      seed: 'barb-purposeful-living-filter', width: 12, height: 10,
      civs: { player: { units: [] }, 'ai-1': { units: [] } },
    });
    state.barbarianCamps = {
      'camp-test': { id: 'camp-test', position: { q: 5, r: 5 }, strength: 5, spawnCooldown: 4 },
    };
    const deadBarb = createUnit('warrior', 'barbarian', { q: 5, r: 5 }, state.idCounters);
    deadBarb.id = 'dead-barb';
    deadBarb.health = 0;
    const airBasedTarget = createUnit('warrior', 'player', { q: 6, r: 5 }, state.idCounters);
    airBasedTarget.id = 'air-based-target';
    airBasedTarget.airBase = { kind: 'city', cityId: 'c-1' };
    state.units = { [deadBarb.id]: deadBarb, [airBasedTarget.id]: airBasedTarget };
    owned(state.civilizations, 'player').units = [airBasedTarget.id];

    const res = processPurposefulBarbarians(state);
    expect(res.moveOrders.some(o => o.unitId === 'dead-barb')).toBe(false);
    expect(res.attackOrders.some(o => o.attackerUnitId === 'dead-barb')).toBe(false);
    expect(res.opponentAI.barbarianCamps['camp-test']?.reasonCodes).not.toContain('camp-defense');
    expect(res.opponentAI.barbarianCamps['camp-test']?.target.kind).toBe('region');
  });
});
