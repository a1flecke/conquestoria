import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { owned, ownedAll, ownedOpponentAI, ownedPirates } from '../helpers/owned-state';

vi.mock('@/adapters/storage/db', () => ({
  dbGet: vi.fn(),
  dbPut: vi.fn(),
  dbDelete: vi.fn(),
  dbGetAllKeys: vi.fn(async () => []),
  dbBatch: vi.fn(),
}));

import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { isPassableForParams, movementStepCostParamsForType } from '@/domain/units/movement-cost.queries';
import { isUnitOnEnterableTerrain } from '@/domain/units/spawn-placement.queries';
import { draftOf, type Draft } from '@/kernel/immutability';
import { createEmptyPirateState, type PirateFactionState } from '@/core/pirate-state';
import type { City, CombatResult, GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { processPiratesForCompletedRound as rawProcessPiratesForCompletedRound, PIRATE_ROUND_TRACE } from '@/systems/pirate-system';
import { fallbackCombatCommandPort } from '@/systems/combat-command-fallback';
const processPiratesForCompletedRound = (
  state: Parameters<typeof rawProcessPiratesForCompletedRound>[0],
  bus: Parameters<typeof rawProcessPiratesForCompletedRound>[1],
  options: Omit<Parameters<typeof rawProcessPiratesForCompletedRound>[2], 'combatPort'> & { combatPort?: Parameters<typeof rawProcessPiratesForCompletedRound>[2]['combatPort'] } = {},
) => rawProcessPiratesForCompletedRound(state, bus, { combatPort: fallbackCombatCommandPort, ...options });
import { createEmptyOpponentAIState } from '@/domain/civs/empty-opponent-ai-state.catalog';
import { PIRATE_FLEET_SIZE_BY_BEHAVIOR, PIRATE_NOTORIETY, PIRATE_REBUILD, PIRATE_SIEGE_BLOCKADE_TURNS } from '@/systems/pirate-definitions';
import { getEraAdvancementTechs } from '@/domain/research/civilization-era.queries';
import { normalizeLoadedState as normalizeLoadedStateForTest } from '@/engine/persistence/save-state-normalization';

function completedTechsForEra(era: number): string[] {
  return Array.from({ length: Math.max(0, era - 1) }, (_, index) => index + 2)
    .flatMap(candidate => {
      const techs = getEraAdvancementTechs(candidate);
      const required = Math.ceil(techs.length * (candidate <= 3 ? 0.5 : candidate <= 8 ? 0.6 : 0.55));
      return techs.slice(0, required).map(tech => tech.id);
    });
}

function fixture(): WorkingState {
  const state = createNewGame(undefined, 'pirate-round', 'small');
  state.turn = 12;
  const tiles: Draft<GameState['map']['tiles']> = {};
  for (let q = 0; q < 12; q++) {
    for (let r = 0; r < 12; r++) {
      tiles[`${q},${r}`] = {
        coord: { q, r }, terrain: 'ocean', elevation: 'lowland', resource: null,
        improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
    }
  }
  tiles['5,5'] = { ...fixtureValue(tiles['5,5']), terrain: 'plains' };
  // Coastal water rings the land, as on a generated map, so coast-only hulls (galleys, corsairs)
  // have water they can sail near the haven.
  for (const tile of Object.values(tiles)) {
    if (tile.terrain === 'ocean' && hexDistance(tile.coord, { q: 5, r: 5 }) === 1) tile.terrain = 'coast';
  }
  state.map = { width: 12, height: 12, wrapsHorizontally: false, rivers: [], tiles };
  state.units = {};
  state.cities = {};
  state.pirates = { ...createEmptyPirateState(), activatedTurn: 1, nextSpawnCheckTurn: 16 };
  for (const civ of ownedAll(state.civilizations)) {
    civ.units = [];
    civ.cities = [];
    civ.gold = 100;
  }
  return state;
}

function addUnit(state: WorkingState, id: string, type: UnitType, owner: string, position: HexCoord): Draft<Unit> {
  const unit: Draft<Unit> = {
    id, type, owner, position, movementPointsLeft: 4, health: 100, experience: 0,
    hasMoved: false, hasActed: false, isResting: false,
  };
  state.units[id] = unit;
  return unit;
}

function addCity(state: WorkingState): Draft<City> {
  const city: Draft<City> = {
    id: 'port', name: 'Port', owner: 'player', position: { q: 5, r: 5 }, population: 3,
    food: 0, foodNeeded: 15, buildings: ['marketplace'], productionQueue: [], productionProgress: 0,
    ownedTiles: [{ q: 5, r: 5 }], workedTiles: [], focus: 'balanced', maturity: 'town',
    unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
  };
  state.cities[city.id] = city;
  owned(state.civilizations, 'player').cities = [city.id];
  return city;
}

function addCityForCiv(state: WorkingState, civId: string): City {
  const city = addCity(state);
  city.owner = civId;
  owned(state.civilizations, 'player').cities = [];
  owned(state.civilizations, civId).cities = [city.id];
  return city;
}

function faction(headquarters: Draft<PirateFactionState['headquarters']>, shipIds: string[]): Draft<PirateFactionState> {
  return {
    id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'blockading',
    maritimeStage: 3, notoriety: 5, shipIds, headquarters, tributeByCiv: {}, demandByCiv: {},
    contract: null, intent: null, transitionGuards: { emittedEventKeys: [] },
  };
}

describe('completed-round pirate coordinator', () => {
  it('threads pressure gating through ecology without faction, unit, intel, notification, or audio side effects', () => {
    const state = fixture();
    state.opponentChallenge = 'explorer';
    state.opponentAI = createEmptyOpponentAIState();
    state.barbarianCamps['existing-pressure'] = {
      id: 'existing-pressure',
      position: { q: 1, r: 1 },
      strength: 5,
      spawnCooldown: 2,
    };
    ownedOpponentAI(state).pressureByCiv.player = {
      activeIndependentThreatIds: ['barbarian:existing-pressure'],
      recoveryUntilTurn: 0,
      lastResolvedThreatTurn: null,
      lastWarningTurnByKey: {},
      lastStrategicAudioTurn: null,
    };
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    state.pirates = {
      ...createEmptyPirateState(),
      activatedTurn: 1,
      nextSpawnCheckTurn: state.turn,
      pressure: { value: 17, suppression: [] },
    };
    const playerCity = {
      ...fixtureValue(Object.values(createNewGame(undefined, 'pirate-city-template', 'small').cities)[0]),
      id: 'distant-port',
      owner: 'player',
      position: { q: 0, r: 0 },
    };
    state.cities[playerCity.id] = playerCity;
    owned(state.civilizations, 'player').cities = [playerCity.id];
    const bus = new EventBus();
    const sideEffects: unknown[] = [];
    bus.on('unit:created', event => sideEffects.push(event));
    bus.on('pirate:faction-spawned', event => sideEffects.push(event));
    bus.on('pirate:audio-cue', event => sideEffects.push(event));

    const result = processPiratesForCompletedRound(state, bus);

    expect(result.state.pirates!.factions).toEqual({});
    expect(result.state.pirates!.pressure.value).toBe(18);
    expect(Object.values(result.state.pirates!.intelByCiv).every(
      viewerIntel => Object.keys(viewerIntel).length === 0,
    )).toBe(true);
    expect(result.state.pendingEvents?.player ?? []).toEqual([]);
    expect(sideEffects).toEqual([]);
  });

  it('does not re-fire a sighting notification for an already-known ship-only pirate intel record across a reload (#1099)', () => {
    // A civ can legitimately have a 'sighted' intel record for a faction whose ships
    // it has seen but whose headquarters it never has (refreshPirateIntel in
    // pirate-presentation.ts). #1099's bug silently dropped exactly this shape on
    // load, so a faction already known to the player looked "new" again the next
    // time its ships were sighted -- a spurious "Pirates sighted" notification and
    // audio cue for a pirate the player had already discovered. This pins the fixed
    // behavior end to end: the intel survives a reload, and no duplicate sighting
    // notification fires for it afterward.
    const state = fixture();
    ownedPirates(state).factions['pirate-1'] = faction(
      { kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100 },
      ['ship-1'],
    );
    addUnit(state, 'ship-1', 'pirate_ironclad', 'pirate-1', { q: 3, r: 3 });
    ownedPirates(state).intelByCiv.player = {
      'pirate-1': {
        factionId: 'pirate-1',
        level: 'sighted',
        discoveredRound: state.turn - 2,
        lastUpdatedRound: state.turn - 2,
        observedUnitIds: ['ship-1'],
      },
    };
    // The ship is visible; the headquarters at (5,5) is not.
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['3,3'] = 'visible';

    const reloaded = normalizeLoadedStateForTest(state);
    expect(fixtureValue(reloaded.pirates!.intelByCiv.player)['pirate-1']).toEqual(
      fixtureValue(state.pirates!.intelByCiv.player)['pirate-1'],
    );

    const bus = new EventBus();
    const audioCues: unknown[] = [];
    bus.on('pirate:audio-cue', event => audioCues.push(event));
    const result = processPiratesForCompletedRound(reloaded, bus);

    const pirateNotifications = (result.state.notificationLog?.player ?? [])
      .filter(entry => entry.review?.kind === 'pirate-faction' && entry.review.factionId === 'pirate-1');
    expect(pirateNotifications).toEqual([]);
    expect(audioCues).toEqual([]);
  });

  it('moves a purposeful fleet along canonical multi-step cohesive paths and retains intent', () => {
    const state = fixture();
    addCity(state);
    // #751: pirate_corsair is coastal-only; this fixture's map is all-ocean apart from the
    // city tile, so both ships need an ocean-going hull now. getPirateFleetLeader
    // (pirate-behavior.ts) picks the leader by highest strength, alphabetical id as
    // tie-break — 'leader' must stay strictly stronger than 'escort' or the tie-break
    // (which favors 'escort' alphabetically) flips who leads. pirate_frigate is the
    // weakest ocean-going pirate hull, so 'leader' uses the next tier up instead.
    addUnit(state, 'leader', 'pirate_ironclad', 'pirate-1', { q: 5, r: 1 });
    addUnit(state, 'escort', 'pirate_frigate', 'pirate-1', { q: 4, r: 1 });
    ownedPirates(state).factions['pirate-1'] = faction({
      kind: 'coastal-enclave',
      position: { q: 1, r: 1 },
      integrity: 100,
      maxIntegrity: 100,
    }, ['leader', 'escort']);
    const before = structuredClone(state);
    const bus = new EventBus();
    const moveEvents: Array<{ unitId: string }> = [];
    bus.on('unit:move', event => moveEvents.push(event));

    const result = processPiratesForCompletedRound(
      state,
      bus,
    );

    expect(state).toEqual(before);
    expect(fixtureValue(result.state.pirates!.factions['pirate-1']).intent).toMatchObject({
      targetCityId: 'port',
      mode: 'engage',
      leaderUnitId: 'leader',
    });
    expect(result.facts.movements.some(movement => movement.path.length > 1)).toBe(true);
    expect(fixtureValue(result.state.units.leader).movementPointsLeft).toBeLessThan(4);
    expect(Math.max(
      Math.abs(fixtureValue(result.state.units.leader).position.q - fixtureValue(result.state.units.escort).position.q),
      Math.abs(fixtureValue(result.state.units.leader).position.r - fixtureValue(result.state.units.escort).position.r),
    )).toBeLessThanOrEqual(2);
    expect(moveEvents).toHaveLength(result.facts.movements.length);
  });

  it('repairs a missing purposeful flagship to the strongest stable surviving hull', () => {
    const state = fixture();
    addUnit(state, 'strong-b', 'pirate_frigate', 'pirate-1', { q: 5, r: 3 });
    addUnit(state, 'strong-a', 'pirate_frigate', 'pirate-1', { q: 5, r: 4 });
    ownedPirates(state).factions['pirate-1'] = faction({
      kind: 'deep-sea-flotilla',
      flagshipUnitId: 'missing',
      relocation: { planned: null, lastRelocatedRound: null },
    }, ['missing', 'strong-b', 'strong-a']);

    const result = processPiratesForCompletedRound(
      state,
      new EventBus(),
    );

    expect(fixtureValue(result.state.pirates!.factions['pirate-1']).headquarters).toMatchObject({
      kind: 'deep-sea-flotilla',
      flagshipUnitId: 'strong-a',
    });
  });

  it('withdraws a damaged purposeful fleet instead of attacking', () => {
    const state = fixture();
    addUnit(state, 'raider', 'pirate_frigate', 'pirate-1', { q: 5, r: 3 }).health = 10;
    addUnit(state, 'target', 'galley', 'player', { q: 5, r: 2 });
    owned(state.civilizations, 'player').units = ['target'];
    ownedPirates(state).factions['pirate-1'] = faction({
      kind: 'coastal-enclave',
      position: { q: 1, r: 1 },
      integrity: 100,
      maxIntegrity: 100,
    }, ['raider']);

    const result = processPiratesForCompletedRound(
      state,
      new EventBus(),
    );

    expect(fixtureValue(result.state.pirates!.factions['pirate-1']).intent?.mode).toBe('withdraw');
    expect(result.facts.attacks).toEqual([]);
    expect(fixtureValue(result.state.units.target).health).toBe(100);
  });

  it('advances factions with deterministic mixed-fleet reinforcements without upgrading old ships', () => {
    const state = fixture();
    ownedPirates(state).nextSpawnCheckTurn = 99;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation', 'triremes'];
    const oldShip = addUnit(state, 'old-galley', 'pirate_galley', 'pirate-1', { q: 6, r: 5 });
    const current = faction({
      kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100,
    }, [oldShip.id]);
    current.behavior = 'raiding';
    current.notoriety = 2;
    current.maritimeStage = 1;
    ownedPirates(state).factions[current.id] = current;
    const bus = new EventBus();
    const createdIds: string[] = [];
    bus.on('unit:created', ({ unit }) => createdIds.push(unit.id));

    const result = processPiratesForCompletedRound(state, bus);
    const advanced = fixtureValue(result.state.pirates!.factions[current.id]);
    const types = advanced.shipIds.map(id => fixtureValue(result.state.units[id]).type);

    expect(advanced.maritimeStage).toBe(3);
    expect(advanced.transitionGuards.lastStageReinforcementRound).toBe(state.turn);
    expect(result.state.units[oldShip.id]).toMatchObject({ type: 'pirate_galley', owner: current.id });
    expect(types).toContain('pirate_frigate');
    expect(createdIds.length).toBeGreaterThan(0);
    expect(createdIds.every(id => advanced.shipIds.includes(id))).toBe(true);
  });

  // #1985: a refit retired the ship leading the fleet's raid and rewrote the roster, but the raid still named the
  // retired ship as its leader. A reload drops such a raid, so a reloaded game planned differently from a live one.
  it('hands the fleet\'s raid to a ship still in the fleet when the refit retires its leader', () => {
    const state = fixture();
    ownedPirates(state).nextSpawnCheckTurn = 99;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation', 'triremes'];
    const ships = ['a-galley', 'b-galley', 'c-galley'].map((id, index) =>
      addUnit(state, id, 'pirate_galley', 'pirate-1', { q: 6, r: 4 + index }));
    const current = faction({
      kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100,
    }, ships.map(ship => ship.id));
    current.behavior = 'raiding';
    current.notoriety = 2;
    current.maritimeStage = 1;
    ownedPirates(state).factions[current.id] = current;
    addUnit(state, 'prize', 'transport', 'player', { q: 9, r: 9 });

    const result = processPiratesForCompletedRound(state, new EventBus());
    const advanced = result.state.pirates!.factions[current.id]!;

    expect(result.state.units['a-galley']).toBeUndefined();
    expect(advanced.shipIds).toContain(advanced.intent!.leaderUnitId);
    expect(result.state.units[advanced.intent!.leaderUnitId!]?.id).toBe(advanced.intent!.leaderUnitId);
  });

  it('reinforces a deep-sea flotilla only with ocean-going hulls, each on water it can sail', () => {
    for (let turn = 12; turn < 32; turn++) {
      const state = fixture();
      state.turn = turn;
      ownedPirates(state).nextSpawnCheckTurn = 99;
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation', 'triremes', 'frigate-construction'];
      const flagship = addUnit(state, 'flagship', 'pirate_frigate', 'pirate-1', { q: 9, r: 9 });
      const current = faction({
        kind: 'deep-sea-flotilla', flagshipUnitId: flagship.id, relocation: { planned: null, lastRelocatedRound: null },
      }, [flagship.id]);
      current.behavior = 'blockading';
      current.maritimeStage = 3;
      ownedPirates(state).factions[current.id] = current;

      const result = processPiratesForCompletedRound(state, new EventBus());
      const advanced = result.state.pirates!.factions[current.id];
      expect(fixtureValue(advanced).maritimeStage, `turn ${turn}`).toBe(4);
      for (const id of fixtureValue(advanced).shipIds) {
        const unit = result.state.units[id];
        expect(isPassableForParams(movementStepCostParamsForType(fixtureValue(unit).type), 'ocean'), `turn ${turn}: ${fixtureValue(unit).type}`).toBe(true);
        expect(isUnitOnEnterableTerrain(result.state, fixtureValue(unit))).toBe(true);
      }
    }
  });

  it('reinforces a haven ringed only by open ocean with ocean-going ships instead of stalling', () => {
    const state = fixture();
    for (const tile of Object.values(owned(state, 'map').tiles)) if (tile.terrain === 'coast') tile.terrain = 'ocean';
    ownedPirates(state).nextSpawnCheckTurn = 99;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation', 'triremes'];
    const current = faction({ kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100 }, []);
    current.behavior = 'blockading';
    current.maritimeStage = 2;
    ownedPirates(state).factions[current.id] = current;

    const result = processPiratesForCompletedRound(state, new EventBus());
    const advanced = result.state.pirates!.factions[current.id];
    expect(fixtureValue(advanced).maritimeStage).toBe(3);
    expect(fixtureValue(advanced).shipIds.length).toBeGreaterThan(0);
    for (const id of fixtureValue(advanced).shipIds) expect(isUnitOnEnterableTerrain(result.state, fixtureValue(result.state.units[id]))).toBe(true);
  });

  it('retires implausibly ancient hulls at late stages while preserving recent escorts', () => {
    const state = fixture();
    ownedPirates(state).nextSpawnCheckTurn = 99;
    owned(owned(state.civilizations, 'player'), 'techState').completed = [
      'galleys', 'navigation', 'triremes', 'frigate-construction', 'ironclad-warships', 'naval-armor', 'dreadnought-construction',
    ];
    addUnit(state, 'ancient-galley', 'pirate_galley', 'pirate-1', { q: 6, r: 6 });
    addUnit(state, 'old-corsair', 'pirate_corsair', 'pirate-1', { q: 6, r: 7 });
    addUnit(state, 'recent-raider', 'pirate_armored_raider', 'pirate-1', { q: 7, r: 6 });
    const current = faction({
      kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100,
    }, ['ancient-galley', 'old-corsair', 'recent-raider']);
    current.maritimeStage = 6;
    ownedPirates(state).factions[current.id] = current;

    const result = processPiratesForCompletedRound(state, new EventBus());
    const types = fixtureValue(result.state.pirates!.factions[current.id]).shipIds.map(id => fixtureValue(result.state.units[id]).type);

    expect(types).toContain('pirate_mothership');
    expect(types).toContain('pirate_armored_raider');
    expect(types).not.toContain('pirate_galley');
    expect(types).not.toContain('pirate_corsair');
    expect(result.state.units['ancient-galley']).toBeUndefined();
    expect(result.state.units['old-corsair']).toBeUndefined();
  });

  it('advances a faction only to the local maritime stage of the civs it threatens (#2333 F4)', () => {
    const state = fixture();
    // Place a lagging Era 3 coastal city for player near the enclave (5,5) and an Era 13 city for ai-1 far away.
    owned(state, 'map').width = 40;
    owned(state, 'map').height = 12;
    for (let q = 12; q < 40; q++) {
      for (let r = 0; r < 12; r++) {
        owned(state, 'map').tiles[`${q},${r}`] = {
          coord: { q, r },
          terrain: q === 35 && r === 5 ? 'plains' : 'ocean',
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
    owned(state, 'cities')['player-port'] = {
      id: 'player-port', name: 'Player Port', owner: 'player', position: { q: 2, r: 5 }, population: 3,
      food: 0, foodNeeded: 15, buildings: [], productionQueue: [], productionProgress: 0,
      ownedTiles: [{ q: 2, r: 5 }], workedTiles: [], focus: 'balanced', maturity: 'town',
      unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
    };
    owned(state, 'cities')['leader-port'] = {
      id: 'leader-port', name: 'Leader Port', owner: 'ai-1', position: { q: 35, r: 5 }, population: 8,
      food: 0, foodNeeded: 15, buildings: [], productionQueue: [], productionProgress: 0,
      ownedTiles: [{ q: 35, r: 5 }], workedTiles: [], focus: 'balanced', maturity: 'town',
      unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
    };
    ownedPirates(state).nextSpawnCheckTurn = 99;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation', 'triremes'];
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = [
      'galleys', 'navigation', 'triremes', 'frigate-construction', 'ironclad-warships',
      'naval-armor', 'dreadnought-construction', 'carrier-warfare', 'ocean-robotics',
    ];

    const oldShip = addUnit(state, 'local-galley', 'pirate_galley', 'pirate-1', { q: 6, r: 5 });
    const current = faction({
      kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100,
    }, [oldShip.id]);
    current.behavior = 'raiding';
    current.notoriety = 2;
    current.maritimeStage = 1;
    ownedPirates(state).factions[current.id] = current;

    const result = processPiratesForCompletedRound(state, new EventBus());
    const advanced = fixtureValue(result.state.pirates!.factions[current.id]);
    expect(advanced.maritimeStage).toBe(3);
  });

  it('defers maritime-stage reinforcement when no legal water placement exists', () => {
    const state = fixture();
    ownedPirates(state).nextSpawnCheckTurn = 99;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation'];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    addUnit(state, 'old-galley', 'pirate_galley', 'pirate-1', { q: 6, r: 6 });
    const current = faction({
      kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100,
    }, ['old-galley']);
    current.behavior = 'patrolling';
    current.notoriety = 0;
    current.maritimeStage = 1;
    ownedPirates(state).factions[current.id] = current;

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(fixtureValue(result.state.pirates!.factions[current.id]).maritimeStage).toBe(1);
    expect(fixtureValue(result.state.pirates!.factions[current.id]).shipIds).toEqual(['old-galley']);
  });

  it('does not enter blockading behavior before maritime Stage 2', () => {
    const state = fixture();
    ownedPirates(state).nextSpawnCheckTurn = 99;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    addUnit(state, 'galley', 'pirate_galley', 'pirate-1', { q: 6, r: 6 });
    const current = faction({
      kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100,
    }, ['galley']);
    current.maritimeStage = 1;
    current.notoriety = 5;
    current.behavior = 'raiding';
    ownedPirates(state).factions[current.id] = current;

    expect(fixtureValue(processPiratesForCompletedRound(state, new EventBus()).state.pirates!.factions[current.id]).behavior)
      .toBe('raiding');
  });

  it('promotes a faction to besieging when notoriety >= threshold and stage >= the siege floor', () => {
    const state = fixture();
    ownedPirates(state).nextSpawnCheckTurn = 99;
    addUnit(state, 'frigate', 'pirate_frigate', 'pirate-1', { q: 6, r: 6 });
    const current = faction({
      kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100,
    }, ['frigate']);
    current.maritimeStage = 3;
    current.notoriety = PIRATE_NOTORIETY.besieging;
    current.behavior = 'blockading';
    ownedPirates(state).factions[current.id] = current;

    expect(fixtureValue(processPiratesForCompletedRound(state, new EventBus()).state.pirates!.factions[current.id]).behavior)
      .toBe('besieging');
  });

  it('does NOT promote to besieging below the siege stage floor, even at high notoriety', () => {
    const state = fixture();
    ownedPirates(state).nextSpawnCheckTurn = 99;
    addUnit(state, 'corsair', 'pirate_corsair', 'pirate-1', { q: 6, r: 6 });
    const current = faction({
      kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100,
    }, ['corsair']);
    current.maritimeStage = 2;
    current.notoriety = PIRATE_NOTORIETY.besieging + 5;
    current.behavior = 'blockading';
    ownedPirates(state).factions[current.id] = current;

    expect(fixtureValue(processPiratesForCompletedRound(state, new EventBus()).state.pirates!.factions[current.id]).behavior)
      .not.toBe('besieging');
  });

  it('activates a legacy campaign past Galleys and warns each viewer once without consuming a spawn check', () => {
    const state = fixture();
    state.pirates = createEmptyPirateState();
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('galleys');
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed.push('galleys');

    const first = processPiratesForCompletedRound(state, new EventBus());
    const replay = processPiratesForCompletedRound(first.state, new EventBus());

    expect(first.state.pirates!.activatedTurn).toBe(12);
    expect(first.state.pirates!.nextSpawnCheckTurn).toBe(16);
    expect(first.state.pirates!.activationWarningDeliveredByCiv).toEqual({ player: true, 'ai-1': true });
    expect(fixtureValue(first.state.notificationLog!.player).filter(entry => /pirate waters/i.test(entry.message))).toHaveLength(1);
    expect(fixtureValue(replay.state.notificationLog!.player).filter(entry => /pirate waters/i.test(entry.message))).toHaveLength(1);
    expect(replay.state.pirates!.nextSpawnCheckTurn).toBe(16);
  });

  it('does not recreate activation-warning state for an eliminated civilization', () => {
    const state = fixture();
    state.pirates = createEmptyPirateState();
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('galleys');
    owned(state.civilizations, 'ai-1').isEliminated = true;
    const original = structuredClone(state);
    const first = processPiratesForCompletedRound(state, new EventBus()).state;
    const repeated = processPiratesForCompletedRound(first, new EventBus()).state;
    expect(first.pirates!.activationWarningDeliveredByCiv).toEqual({ player: true });
    expect(repeated.pirates!.activationWarningDeliveredByCiv).toEqual({ player: true });
    expect(first.notificationLog?.['ai-1'] ?? []).toEqual([]);
    expect(fixtureValue(repeated.notificationLog?.player).filter(entry => /pirate waters/i.test(entry.message))).toHaveLength(1);
    expect(state).toEqual(original);
  });

  it('uses the approved phase order and final ship positions for same-round raids and blockades', () => {
    const state = fixture();
    addCity(state);
    addUnit(state, 'ship-a', 'pirate_frigate', 'pirate-1', { q: 5, r: 3 });
    // #751: pirate_corsair is coastal-only; this fixture's map is all-ocean apart from the
    // city tile, so use an ocean-going hull instead.
    addUnit(state, 'ship-b', 'pirate_ironclad', 'pirate-1', { q: 4, r: 3 });
    ownedPirates(state).factions['pirate-1'] = faction({
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, ['ship-a', 'ship-b']);

    const bus = new EventBus();
    const movementEvents: Array<{ unitId: string; from: HexCoord; to: HexCoord; path: HexCoord[] }> = [];
    bus.on('unit:move', event => movementEvents.push(event));
    const result = processPiratesForCompletedRound(state, bus);

    expect(result.trace).toEqual(PIRATE_ROUND_TRACE);
    expect(result.facts.movements).toHaveLength(2);
    expect(movementEvents).toEqual(result.facts.movements.map(movement => ({
      ...movement,
      path: [movement.from, ...movement.path],
    })));
    expect(result.economyModifiers.plunderByCiv.player).toBe(12);
    expect(result.economyModifiers.blockadedCityIds).toEqual(['port']);
  });

  it('does not reset or attack with ships that relocated in the same phase', () => {
    const state = fixture();
    addUnit(state, 'flagship', 'pirate_frigate', 'pirate-1', { q: 5, r: 3 });
    addUnit(state, 'target', 'galley', 'player', { q: 5, r: 1 });
    owned(state.civilizations, 'player').units = ['target'];
    ownedPirates(state).factions['pirate-1'] = faction({
      kind: 'deep-sea-flotilla', flagshipUnitId: 'flagship', relocation: {
        lastRelocatedRound: null,
        planned: { plannedRound: 11, resolvesOnRound: 12, direction: 'south-east', path: [{ q: 6, r: 3 }, { q: 7, r: 3 }] },
      },
    }, ['flagship']);

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(result.facts.movements.some(movement => movement.unitId === 'flagship')).toBe(true);
    expect(result.facts.attacks).toEqual([]);
    expect(result.state.units.flagship).toMatchObject({ hasActed: true, movementPointsLeft: 0 });
    expect(fixtureValue(result.state.units.target).health).toBe(100);
  });

  it('emits canonical combat results so visible pirate attacks animate through the shared path', () => {
    const state = fixture();
    addUnit(state, 'raider', 'pirate_frigate', 'pirate-1', { q: 5, r: 3 });
    addUnit(state, 'target', 'galley', 'player', { q: 5, r: 2 });
    owned(state.civilizations, 'player').units = ['target'];
    ownedPirates(state).factions['pirate-1'] = faction({
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, ['raider']);
    const bus = new EventBus();
    const combatEvents: CombatResult[] = [];
    bus.on('combat:resolved', event => combatEvents.push(event.result));

    const result = processPiratesForCompletedRound(state, bus);

    expect(result.facts.attacks).toHaveLength(1);
    expect(combatEvents).toEqual(result.facts.attacks);
  });

  it('normalizes expired protection and contracts before choosing targets and remains replay-safe', () => {
    const state = fixture();
    addCity(state);
    addUnit(state, 'ship', 'pirate_frigate', 'pirate-1', { q: 5, r: 4 });
    const current = faction({
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, ['ship']);
    current.tributeByCiv.player = { paidRound: 1, protectedUntilRound: 12 };
    current.contract = {
      employerId: 'ai-1', targetId: 'player', startedRound: 1, expiresAfterRound: 12,
      successfulRaidCount: 0, exposed: false, exposureResolvedRaidKeys: [],
    };
    ownedPirates(state).factions[current.id] = current;

    const first = processPiratesForCompletedRound(state, new EventBus());
    const replay = processPiratesForCompletedRound(first.state, new EventBus());

    expect(fixtureValue(first.state.pirates!.factions[current.id]).tributeByCiv.player).toBeUndefined();
    expect(fixtureValue(first.state.pirates!.factions[current.id]).contract).toBeNull();
    expect(first.economyModifiers.plunderByCiv.player).toBe(12);
    expect(replay.events.filter(event => event.type === 'activated')).toHaveLength(0);
  });
});

describe('pirate naval siege (#522)', () => {
  function besiegingFaction(streakBeforeThisRound: number): Draft<PirateFactionState> {
    const f = faction({
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, ['ship-a', 'ship-b']);
    f.behavior = 'besieging';
    f.maritimeStage = 3;
    f.notoriety = PIRATE_NOTORIETY.besieging;
    f.blockadeStreakByCity = { port: streakBeforeThisRound };
    return f;
  }

  function siegeReadyState(cityHp: number): WorkingState {
    const state = fixture();
    addCity(state);
    state.cities.port = { ...state.cities.port!, hp: cityHp };
    addUnit(state, 'ship-a', 'pirate_frigate', 'pirate-1', { q: 5, r: 3 });
    // #751: pirate_corsair is coastal-only (stage-2 hull) and this fixture's map is all-ocean
    // apart from the city tile, so a coastal-only hull can never legally occupy any of these
    // positions. Use pirate_ironclad (ocean-going) instead — the siege tests here exercise
    // general blockade/siege behavior, not anything specific to the corsair hull.
    addUnit(state, 'ship-b', 'pirate_ironclad', 'pirate-1', { q: 4, r: 3 });
    ownedPirates(state).factions['pirate-1'] = besiegingFaction(PIRATE_SIEGE_BLOCKADE_TURNS - 1);
    return state;
  }

  it('fully blocks siege damage when the city has a garrison', () => {
    const state = siegeReadyState(50);
    addUnit(state, 'garrison', 'warrior', 'player', { q: 5, r: 5 });

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(result.state.cities.port!.hp).toBe(50);
  });

  it('damages an undefended city once the blockade streak reaches the threshold', () => {
    const state = siegeReadyState(50);

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(result.state.cities.port!.hp).toBeLessThan(50);
    expect(result.state.pirates!.factions['pirate-1']!.blockadeStreakByCity?.port).toBe(PIRATE_SIEGE_BLOCKADE_TURNS);
  });

  it('does not damage a city before the blockade streak reaches the threshold', () => {
    const state = siegeReadyState(50);
    ownedPirates(state).factions['pirate-1']!.blockadeStreakByCity = { port: PIRATE_SIEGE_BLOCKADE_TURNS - 2 };

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(result.state.cities.port!.hp).toBe(50);
  });

  it('balance: no siege stage one-shots a full-HP undefended city (a prepared player always gets multiple rounds)', () => {
    for (const stage of [3, 4, 5] as const) {
      const state = siegeReadyState(100);
      ownedPirates(state).factions['pirate-1']!.maritimeStage = stage;

      const result = processPiratesForCompletedRound(state, new EventBus());

      expect(result.state.cities.port!.hp).toBeGreaterThan(0);
    }
  });

  it('balance: a garrisoned city takes zero cumulative damage across repeated besieging rounds at every stage', () => {
    for (const stage of [3, 4, 5] as const) {
      let state = siegeReadyState(100);
      ownedPirates(state).factions['pirate-1']!.maritimeStage = stage;
      addUnit(state, 'garrison', 'warrior', 'player', { q: 5, r: 5 });

      for (let round = 0; round < 5; round++) {
        const result = processPiratesForCompletedRound({ ...state, turn: state.turn + round }, new EventBus());
        state = workingStateOf(result.state);
      }

      expect(state.cities.port!.hp).toBe(100);
    }
  });

  it('sacks (never destroys) a civ\'s last remaining city even past the destruction era', () => {
    const state = siegeReadyState(2);
    state.era = 12;
    owned(owned(state.civilizations, 'player'), 'techState').completed = completedTechsForEra(12);
    state.opponentChallenge = 'veteran';

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(result.state.cities.port!.hp).toBe(1);
    expect(result.events.some(event => event.type === 'city-razed')).toBe(false);
  });

  it('destroys a non-last city past the destruction era and emits pirate:city-destroyed', () => {
    const state = siegeReadyState(2);
    state.era = 12;
    owned(owned(state.civilizations, 'player'), 'techState').completed = completedTechsForEra(12);
    state.opponentChallenge = 'veteran';
    state.cities.second = { ...state.cities.port!, id: 'second', hp: 100, position: { q: 8, r: 8 } };
    owned(state.civilizations, 'player').cities = ['port', 'second'];

    const bus = new EventBus();
    const destroyedEvents: Array<{ cityId: string; ownerId: string; factionId: string }> = [];
    bus.on('pirate:city-destroyed', event => destroyedEvents.push(event));

    const result = processPiratesForCompletedRound(state, bus);

    expect(result.state.cities.port).toBeUndefined();
    expect(destroyedEvents).toEqual([{ cityId: 'port', ownerId: 'player', factionId: 'pirate-1' }]);
    expect(result.events.some(event => event.type === 'city-razed' && event.cityId === 'port')).toBe(true);
  });

  // #1274: `isOwnersLastCity` must read the authoritative city set in `state.cities`,
  // not the denormalized `civ.cities` roster. Both fixtures below are deliberately
  // inconsistent on purpose (the roster invariant normally holds, asserted every
  // round) so the *source* that decides is observable.
  it('destroys a non-last city even when the owner roster is stale and lists only one (#1274)', () => {
    const state = siegeReadyState(2);
    state.era = 12;
    owned(owned(state.civilizations, 'player'), 'techState').completed = completedTechsForEra(12);
    state.opponentChallenge = 'veteran';
    // Authoritative ownership: the player owns TWO cities (port + second)...
    state.cities.second = { ...state.cities.port!, id: 'second', hp: 100, position: { q: 8, r: 8 } };
    // ...but the denormalized roster is stale and lists only the besieged one.
    owned(state.civilizations, 'player').cities = ['port'];

    const bus = new EventBus();
    const destroyedEvents: Array<{ cityId: string }> = [];
    bus.on('pirate:city-destroyed', event => destroyedEvents.push(event));

    const result = processPiratesForCompletedRound(state, bus);

    expect(result.state.cities.port).toBeUndefined();
    expect(destroyedEvents.map(event => event.cityId)).toEqual(['port']);
  });

  it('sacks the authoritative last city even when the owner roster overcounts (#1274)', () => {
    const state = siegeReadyState(2);
    state.era = 12;
    owned(owned(state.civilizations, 'player'), 'techState').completed = completedTechsForEra(12);
    state.opponentChallenge = 'veteran';
    // Authoritative ownership: the player owns ONLY port...
    // ...but the roster overcounts with a city that no longer exists.
    owned(state.civilizations, 'player').cities = ['port', 'ghost'];

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(result.state.cities.port!.hp).toBe(1);
  });

  it('emits exactly one "siege" alert on the transition into falling HP, not every damaging round', () => {
    const state = siegeReadyState(100);

    const first = processPiratesForCompletedRound(state, new EventBus());
    expect(first.events.filter(event => event.type === 'siege')).toHaveLength(1);

    const second = processPiratesForCompletedRound({ ...first.state, turn: state.turn + 1 }, new EventBus());
    expect(second.events.filter(event => event.type === 'siege')).toHaveLength(0);
  });

  it('does not besiege a city that is only blockaded, not besieging-tier', () => {
    const state = siegeReadyState(50);
    ownedPirates(state).factions['pirate-1']!.behavior = 'blockading';

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(result.state.cities.port!.hp).toBe(50);
  });

  it('hot-seat: the blockade streak and siege damage advance once per completed round, not once per human civ turn', () => {
    // processPiratesForCompletedRound is the exact entrypoint hot-seat's
    // runCompletedRound/processTurn call exactly once per completed round -- never once
    // per human player-turn within that round (mirrors the #549 HP-regen contract). Both
    // 'player' and 'ai-1' are marked human here to model a hot-seat game; a bug that
    // scoped this per-human-turn instead of per-round would double the streak/damage.
    const state = siegeReadyState(100);
    owned(state.civilizations, 'player').isHuman = true;
    owned(state.civilizations, 'ai-1').isHuman = true;

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(result.state.pirates!.factions['pirate-1']!.blockadeStreakByCity?.port).toBe(PIRATE_SIEGE_BLOCKADE_TURNS);
    expect(result.events.filter(event => event.type === 'siege')).toHaveLength(1);
  });

  it('actor parity: a non-player (AI) civ\'s coastal city can be besieged and sacked by the same path', () => {
    const state = fixture();
    addCity(state);
    state.cities.port = { ...state.cities.port!, owner: 'ai-1', hp: 2 };
    owned(state.civilizations, 'player').cities = [];
    owned(state.civilizations, 'ai-1').cities = ['port'];
    addUnit(state, 'ship-a', 'pirate_frigate', 'pirate-1', { q: 5, r: 3 });
    // #751: pirate_corsair is coastal-only; this fixture's map is all-ocean apart from the
    // city tile, so use an ocean-going hull instead.
    addUnit(state, 'ship-b', 'pirate_ironclad', 'pirate-1', { q: 4, r: 3 });
    ownedPirates(state).factions['pirate-1'] = besiegingFaction(PIRATE_SIEGE_BLOCKADE_TURNS - 1);
    state.era = 12;
    state.opponentChallenge = 'veteran';

    const result = processPiratesForCompletedRound(state, new EventBus());

    // 'ai-1' has only this one city, so the last-city guard forces a sack, never a
    // destroy -- pirates can pressure and plunder an AI civ but never eliminate it.
    expect(result.state.cities.port!.hp).toBe(1);
    expect(result.economyModifiers).toEqual({ plunderByCiv: { 'ai-1': 12 }, blockadedCityIds: ['port'] });
  });

  it('applies counter-fire to a besieging ship attacking a walled, ungarrisoned city (#522)', () => {
    const state = siegeReadyState(100);
    state.cities.port = { ...state.cities.port!, buildings: ['walls'], population: 20 };

    const shipBefore = state.units['ship-a']!.health;
    const result = processPiratesForCompletedRound(state, new EventBus());

    const shipAfter = result.state.units['ship-a']?.health ?? 0;
    expect(shipAfter).toBeLessThan(shipBefore);
  });

  it('does not counter-fire when the besieged city has no walls', () => {
    const state = siegeReadyState(100);
    state.cities.port = { ...state.cities.port!, buildings: [], population: 20 };

    const shipBefore = state.units['ship-a']!.health;
    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(result.state.units['ship-a']?.health ?? 0).toBe(shipBefore);
  });

  it('fires Coastal Battery once from actual naval HP loss and emits an owner-safe Battery event', () => {
    const state = siegeReadyState(100);
    state.cities.port = { ...state.cities.port!, buildings: ['coastal_battery'] };
    ownedPirates(state).factions['pirate-1']!.maritimeStage = 5;
    const bus = new EventBus();
    const onBattery = vi.fn();
    bus.on('city:coastal-battery-fired', onBattery);

    const result = processPiratesForCompletedRound(state, bus);
    const event = onBattery.mock.calls[0]?.[0];
    const hpLost = 100 - (result.state.cities.port!.hp ?? 100);

    expect(event).toMatchObject({ cityId: 'port', recipientCivId: 'player', source: 'pirate' });
    expect(event.damage).toBe(Math.min(12, Math.round(hpLost * 0.2)));
    expect(result.state.cities.port!.coastalBatteryCounterfireTurn).toBe(state.turn);
    expect(result.state.units['ship-a']!.health).toBe(100 - event.damage);

    const repeated = processPiratesForCompletedRound(result.state, bus);
    expect(onBattery).toHaveBeenCalledTimes(1);
    expect(repeated.state.units['ship-a']!.health).toBe(result.state.units['ship-a']!.health);
  });

  it('emits city:counter-fire so the player gets feedback that their walls fought back (#522)', () => {
    const state = siegeReadyState(100);
    state.cities.port = { ...state.cities.port!, buildings: ['walls'], population: 20 };

    const bus = new EventBus();
    const onCounterFire = vi.fn();
    bus.on('city:counter-fire', onCounterFire);
    processPiratesForCompletedRound(state, bus);

    expect(onCounterFire).toHaveBeenCalledWith(expect.objectContaining({ cityId: 'port', source: 'pirate' }));
  });
});

describe('AI pirate pressure eligibility (#528 MR2 Task 2.2)', () => {
  function aiTargetState(): WorkingState {
    const state = fixture();
    addCityForCiv(state, 'ai-1');
    addUnit(state, 'leader', 'pirate_frigate', 'pirate-1', { q: 5, r: 1 });
    ownedPirates(state).factions['pirate-1'] = faction({
      kind: 'coastal-enclave',
      position: { q: 1, r: 1 },
      integrity: 100,
      maxIntegrity: 100,
    }, ['leader']);
    state.opponentAI = createEmptyOpponentAIState();
    return state;
  }

  it('reserves independent-threat pressure against an AI civ when aiPressure is "pirates" (default since #528 MR2)', () => {
    const state = aiTargetState();
    state.settings = { ...state.settings, aiPressure: 'pirates' };

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(fixtureValue(result.state.pirates!.factions['pirate-1']).intent).toMatchObject({ targetCivId: 'ai-1' });
    expect(result.state.opponentAI!.pressureByCiv['ai-1']?.activeIndependentThreatIds)
      .toEqual(['pirate:pirate-1']);
  });

  it('does not reserve pressure against an AI civ when aiPressure is explicitly off', () => {
    const state = aiTargetState();
    state.settings = { ...state.settings, aiPressure: 'off' };

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(fixtureValue(result.state.pirates!.factions['pirate-1']).intent).toMatchObject({ targetCivId: 'ai-1' });
    expect(result.state.opponentAI!.pressureByCiv['ai-1']?.activeIndependentThreatIds ?? [])
      .toEqual([]);
  });
});

describe('a withdrawing fleet makes for water it can sail (#2302)', () => {
  it('passes by a landlocked pool beside its haven, though the pool is nearer', () => {
    const state = fixture();
    const haven = { q: 3, r: 6 };
    const pool = { q: 4, r: 6 };
    for (const coord of [haven, ...mapNeighbors(state.map, pool)]) draftOf(fixtureValue(state.map.tiles[hexKey(coord)])).terrain = 'plains';
    addUnit(state, 'raider', 'pirate_frigate', 'pirate-1', { q: 7, r: 6 }).health = 10;
    ownedPirates(state).factions['pirate-1'] = faction({
      kind: 'coastal-enclave', position: haven, integrity: 100, maxIntegrity: 100,
    }, ['raider']);

    const result = processPiratesForCompletedRound(state, new EventBus());

    expect(hexDistance(fixtureValue(result.state.units.raider).position, haven)).toBeLessThan(4);
  });

  it('sanitizes non-finite pirate notoriety and spawnedRound during behavior advancement', () => {
    const state = fixture();
    addUnit(state, 'raider', 'pirate_frigate', 'pirate-1', { q: 7, r: 6 });
    const badFaction = faction({
      kind: 'coastal-enclave', position: { q: 3, r: 6 }, integrity: 100, maxIntegrity: 100,
    }, ['raider']);
    badFaction.notoriety = Number.NaN;
    badFaction.spawnedRound = Number.NaN;
    ownedPirates(state).factions['pirate-1'] = badFaction;

    const result = processPiratesForCompletedRound(state, new EventBus());
    expect(Number.isFinite(fixtureValue(result.state.pirates!.factions['pirate-1']).notoriety)).toBe(true);
  });
});

describe('pirate fleets rebuild up to their behavior cap (#2333 F5)', () => {
  function rebuildFixture(integrity = 100, challenge: GameState['opponentChallenge'] = 'standard'): WorkingState {
    const state = fixture();
    state.opponentChallenge = challenge;
    owned(state.civilizations, 'player').challenge = challenge;
    addUnit(state, 'raider-1', 'pirate_frigate', 'pirate-1', { q: 4, r: 4 });
    ownedPirates(state).factions['pirate-1'] = {
      ...faction({
        kind: 'coastal-enclave',
        position: { q: 3, r: 6 },
        integrity,
        maxIntegrity: 100,
      }, ['raider-1']),
      behavior: 'raiding',
      maritimeStage: 3,
      notoriety: PIRATE_NOTORIETY.raiding,
      transitionGuards: {
        emittedEventKeys: [],
        rebuildProgress: PIRATE_REBUILD.threshold - 1,
      },
    };
    return state;
  }

  it('launches a replacement ship once rebuild progress reaches threshold and never exceeds behavior cap', () => {
    const state = rebuildFixture();
    const bus = new EventBus();
    const onCreated = vi.fn();
    bus.on('unit:created', onCreated);

    const afterLaunch = processPiratesForCompletedRound(state, bus);
    const factionAfter = fixtureValue(afterLaunch.state.pirates!.factions['pirate-1']);
    expect(factionAfter.shipIds.length).toBe(2);
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(factionAfter.transitionGuards.rebuildProgress).toBeUndefined();

    // Run enough rounds to hit the raiding cap (3) and verify it never grows past the cap.
    let current = afterLaunch.state;
    const maxCap = PIRATE_FLEET_SIZE_BY_BEHAVIOR.raiding.max;
    for (let i = 0; i < PIRATE_REBUILD.threshold * 3; i++) {
      current = processPiratesForCompletedRound({ ...current, turn: current.turn + 1 }, bus).state;
      const currentFaction = fixtureValue(current.pirates!.factions['pirate-1']);
      const liveShips = currentFaction.shipIds.filter(id => Boolean(current.units[id]));
      const cap = PIRATE_FLEET_SIZE_BY_BEHAVIOR[currentFaction.behavior].max;
      expect(liveShips.length).toBeLessThanOrEqual(cap);
    }
    const finalFaction = fixtureValue(current.pirates!.factions['pirate-1']);
    const finalLive = finalFaction.shipIds.filter(id => Boolean(current.units[id]));
    expect(finalLive.length).toBeGreaterThanOrEqual(maxCap);
  });

  it('slows passive rebuilding below 75% enclave integrity and stalls rebuilding below 35%', () => {
    const damaged = rebuildFixture(60);
    const afterDamaged = processPiratesForCompletedRound(damaged, new EventBus());
    const damagedFaction = fixtureValue(afterDamaged.state.pirates!.factions['pirate-1']);
    expect(damagedFaction.shipIds.length).toBe(1);
    expect(damagedFaction.transitionGuards.rebuildProgress).toBe(PIRATE_REBUILD.threshold - 1);

    const critical = rebuildFixture(30);
    const afterCritical = processPiratesForCompletedRound(critical, new EventBus());
    const criticalFaction = fixtureValue(afterCritical.state.pirates!.factions['pirate-1']);
    expect(criticalFaction.shipIds.length).toBe(1);
    expect(criticalFaction.transitionGuards.rebuildProgress).toBe(PIRATE_REBUILD.threshold - 1);
  });

  it('pauses passive rebuild during a ship-loss cooldown and paces Explorer more gently than Standard', () => {
    const paused = rebuildFixture();
    ownedPirates(paused).factions['pirate-1']!.transitionGuards = {
      emittedEventKeys: [],
      rebuildProgress: PIRATE_REBUILD.threshold - 1,
      rebuildPausedUntilRound: paused.turn + 1,
    };
    const afterPaused = processPiratesForCompletedRound(paused, new EventBus());
    expect(fixtureValue(afterPaused.state.pirates!.factions['pirate-1']).shipIds.length).toBe(1);
    expect(fixtureValue(afterPaused.state.pirates!.factions['pirate-1']).transitionGuards.rebuildProgress)
      .toBe(PIRATE_REBUILD.threshold - 1);

    // Odd turn on Explorer yields 0 passive gain vs +1 on Standard.
    const explorer = rebuildFixture(100, 'explorer');
    explorer.turn = 13;
    const standard = rebuildFixture(100, 'standard');
    standard.turn = 13;
    const afterExplorer = processPiratesForCompletedRound(explorer, new EventBus());
    const afterStandard = processPiratesForCompletedRound(standard, new EventBus());
    expect(fixtureValue(afterExplorer.state.pirates!.factions['pirate-1']).shipIds.length).toBe(1);
    expect(fixtureValue(afterStandard.state.pirates!.factions['pirate-1']).shipIds.length).toBe(2);
  });

  it('preserves rebuild guards across save normalization and loads legacy saves cleanly', () => {
    const state = rebuildFixture();
    ownedPirates(state).factions['pirate-1']!.transitionGuards = {
      emittedEventKeys: [],
      rebuildProgress: 4,
      rebuildPausedUntilRound: 18,
    };
    const normalized = normalizeLoadedStateForTest(state);
    expect(normalized.pirates?.factions['pirate-1']?.transitionGuards.rebuildProgress).toBe(4);
    expect(normalized.pirates?.factions['pirate-1']?.transitionGuards.rebuildPausedUntilRound).toBe(18);

    const legacy = rebuildFixture();
    ownedPirates(legacy).factions['pirate-1']!.transitionGuards = { emittedEventKeys: [] };
    const normalizedLegacy = normalizeLoadedStateForTest(legacy);
    expect(normalizedLegacy.pirates?.factions['pirate-1']?.transitionGuards.rebuildProgress).toBeUndefined();
    const ticked = processPiratesForCompletedRound(normalizedLegacy, new EventBus());
    expect(ticked.state.pirates?.factions['pirate-1']?.transitionGuards.rebuildProgress).toBe(PIRATE_REBUILD.passiveGainPerRound);
  });
});

