import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { City, GameMap, HexCoord, Unit } from '@/core/types';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { Draft } from '@/kernel/immutability';
import { createEmptyPirateState, type PirateFactionState } from '@/core/pirate-state';
import { canPirateHullSail } from '@/domain/roster/pirate-hulls.catalog';
import {
  applyRegionalSuppression,
  calculatePiratePressureGain,
  choosePirateSpawn,
  getCoastalEnclaveCandidates,
  getFlotillaCandidates,
  getLocalPirateMaritimeStage,
  getPirateMaritimeStage,
  processPirateEcology,
  spawnPirateFaction,
} from '@/systems/pirate-ecology';
import { owned, ownedAll, ownedPirates } from '../helpers/owned-state';

function mapWith(
  entries: Array<[number, number, GameMap['tiles'][string]['terrain'], (string | null)?]>,
  width = 12,
  height = 12,
  wrapsHorizontally = false,
): GameMap {
  return {
    width,
    height,
    wrapsHorizontally,
    rivers: [],
    tiles: Object.fromEntries(entries.map(([q, r, terrain, owner = null]) => [`${q},${r}`, {
      coord: { q, r }, terrain, elevation: 'lowland', resource: null,
      improvement: 'none', owner, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    }])),
  };
}

function stateWithMap(map: GameMap, size: 'small' | 'medium' | 'large' = 'small'): WorkingState {
  const state = createNewGame(undefined, `pirate-ecology-${size}`, size);
  state.map = map;
  state.cities = {};
  state.units = {};
  state.pirates = createEmptyPirateState();
  for (const civ of ownedAll(state.civilizations)) {
    civ.cities = [];
    civ.units = [];
    civ.visibility = { tiles: {}, lastSeen: {} };
    owned(civ, 'techState').completed = [];
  }
  return state;
}

function addCity(state: WorkingState, id: string, owner: string, position: HexCoord, buildings: string[] = []): City {
  const city: City = {
    id, owner, position, name: id, population: 1, food: 0, foodNeeded: 15,
    buildings, productionQueue: [], productionProgress: 0, ownedTiles: [position],
    workedTiles: [], focus: 'balanced', maturity: 'outpost',
    unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
  };
  state.cities[id] = city;
  owned(state.civilizations, owner).cities.push(id);
  return city;
}

function addCombatUnit(state: WorkingState, id: string, owner: string, position: HexCoord): Unit {
  const unit: Unit = {
    id, type: 'warrior', owner, position, movementPointsLeft: 2, health: 100,
    experience: 0, hasMoved: false, hasActed: false, isResting: false,
  };
  state.units[id] = unit;
  owned(state.civilizations, owner).units.push(id);
  return unit;
}

function faction(id: `pirate-${number}`, headquarters: Draft<PirateFactionState['headquarters']>): Draft<PirateFactionState> {
  return {
    id, name: id, spawnedRound: 1, behavior: 'patrolling', maritimeStage: 2,
    notoriety: 0, shipIds: [], headquarters, tributeByCiv: {}, demandByCiv: {},
    contract: null, intent: null, transitionGuards: { emittedEventKeys: [] },
  };
}

const ENCLAVE_MAP = mapWith([
  [3, 3, 'plains'], [3, 2, 'coast'], [4, 2, 'coast'], [4, 3, 'coast'],
  [2, 3, 'coast'], [2, 4, 'coast'], [3, 4, 'coast'],
]);

describe('pirate activation and pressure', () => {
  it('does not activate before a major civilization completes Galleys', () => {
    const state = stateWithMap(ENCLAVE_MAP);
    const next = processPirateEcology(state, new EventBus(), 'inactive');
    expect(next).toBe(state);
    expect(next.pirates!.activatedTurn).toBeNull();
  });

  it('activates at Galleys, seeds pressure 4, and leaves viewer warning delivery separate', () => {
    const state = stateWithMap(ENCLAVE_MAP);
    state.turn = 10;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    const next = processPirateEcology(state, new EventBus(), 'activate');
    expect(next.pirates).toMatchObject({
      activatedTurn: 10,
      nextSpawnCheckTurn: 14,
      pressure: { value: 4 },
      activationWarningDeliveredByCiv: {},
    });
  });

  it('derives maritime stage from the highest completed major capability across all 9 stages', () => {
    const state = stateWithMap(ENCLAVE_MAP);
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation', 'triremes'];
    expect(getPirateMaritimeStage(state)).toBe(3);
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed.push('frigate-construction');
    expect(getPirateMaritimeStage(state)).toBe(4);
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed.push('ocean-robotics');
    expect(getPirateMaritimeStage(state)).toBe(9);
  });

  it('adds exact scheduled pressure from stage, coastal routes, and wealthy coastal cities', () => {
    const state = stateWithMap(mapWith([
      [2, 2, 'plains'], [2, 1, 'coast'], [8, 8, 'plains'], [8, 7, 'coast'],
    ]));
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation', 'triremes'];
    addCity(state, 'wealthy', 'player', { q: 2, r: 2 }, ['stock_exchange', 'marketplace']);
    addCity(state, 'port', 'ai-1', { q: 8, r: 8 });
    owned(state, 'marketplace').tradeRoutes = [{
      id: 'route-1', fromCityId: 'wealthy', toCityId: 'port', goldPerTrip: 8, turnsPerTrip: 4,
    }];
    expect(calculatePiratePressureGain(state, 3)).toBe(6);
  });

  it('runs one spawn on a four-round check and spends only the threshold', () => {
    const state = stateWithMap(ENCLAVE_MAP);
    state.turn = 10;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    const activated = processPirateEcology(state, new EventBus(), 'spawn-once');
    const due = { ...activated, turn: 14 };
    const next = processPirateEcology(due, new EventBus(), 'spawn-once');
    expect(Object.keys(next.pirates!.factions)).toHaveLength(1);
    expect(next.pirates!.pressure.value).toBe(0);
    expect(next.pirates!.nextSpawnCheckTurn).toBe(18);
  });

  it('keeps capped pressure unspent and retries later when no habitat is legal', () => {
    const state = stateWithMap(mapWith([[1, 1, 'plains']]));
    state.turn = 20;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    state.pirates = {
      ...createEmptyPirateState(), activatedTurn: 1, nextSpawnCheckTurn: 20,
      pressure: { value: 17, suppression: [] },
    };
    const next = processPirateEcology(state, new EventBus(), 'no-site');
    expect(next.pirates!.pressure.value).toBe(18);
    expect(next.pirates!.nextSpawnCheckTurn).toBe(24);
    expect(next.pirates!.factions).toEqual({});
  });

  it('keeps pressure and all side effects unspent when the independent-threat policy denies a spawn', () => {
    const state = stateWithMap(mapWith([
      [3, 3, 'plains'], [3, 2, 'coast'], [4, 2, 'coast'], [4, 3, 'coast'],
      [8, 3, 'plains'],
    ]));
    state.turn = 20;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    addCity(state, 'nearby-port', 'player', { q: 8, r: 3 });
    state.pirates = {
      ...createEmptyPirateState(),
      activatedTurn: 1,
      nextSpawnCheckTurn: 20,
      pressure: { value: 17, suppression: [] },
    };
    const beforeCounters = structuredClone(state.idCounters);
    const bus = new EventBus();
    const created: string[] = [];
    const audio: unknown[] = [];
    const spawned: unknown[] = [];
    bus.on('unit:created', event => created.push(event.unit.id));
    bus.on('pirate:faction-spawned', event => spawned.push(event));
    bus.on('pirate:audio-cue', event => audio.push(event));

    const next = processPirateEcology(state, bus, 'denied-pressure', {
      spawnPolicy: {
        canStart: (_candidateState, candidate) => {
          expect(candidate.threatId).toBe('pirate:pirate-1');
          expect(candidate.affectedHumanIds).toEqual(['player']);
          return false;
        },
      },
    });

    expect(next.pirates!.pressure.value).toBe(18);
    expect(next.pirates!.nextSpawnCheckTurn).toBe(24);
    expect(next.pirates!.factions).toEqual({});
    expect(next.pirates!.intelByCiv).toEqual({});
    expect(next.idCounters).toEqual(beforeCounters);
    expect(created).toEqual([]);
    expect(spawned).toEqual([]);
    expect(audio).toEqual([]);
  });
});

describe('pirate habitat candidates', () => {
  it('uses land shoreline anchors for enclaves and ocean-only anchors for flotillas', () => {
    const state = stateWithMap(mapWith([
      [3, 3, 'plains'], [3, 2, 'coast'], [8, 8, 'ocean'], [8, 7, 'coast'],
    ]));
    expect(getCoastalEnclaveCandidates(state).map(candidate => candidate.position)).toContainEqual({ q: 3, r: 3 });
    expect(getCoastalEnclaveCandidates(state).some(candidate => candidate.position.q === 3 && candidate.position.r === 2)).toBe(false);
    expect(getFlotillaCandidates(state).map(candidate => candidate.position)).toEqual([{ q: 8, r: 8 }]);
  });

  it('never offers a tile a barbarian camp already holds (#1704)', () => {
    const state = stateWithMap(mapWith([[3, 3, 'plains'], [3, 2, 'coast']]));
    expect(getCoastalEnclaveCandidates(state)).toHaveLength(1);
    state.barbarianCamps = {
      'camp-1': { id: 'camp-1', position: { q: 3, r: 3 }, strength: 5, spawnCooldown: 5 },
    } as typeof state.barbarianCamps;
    expect(getCoastalEnclaveCandidates(state)).toHaveLength(0);
  });

  it('requires every covert claimed-coast condition independently', () => {
    const makeClaimed = () => {
      const state = stateWithMap(mapWith([[5, 5, 'plains', 'player'], [5, 4, 'coast']]));
      owned(owned(state.civilizations, 'player'), 'visibility').tiles['5,5'] = 'fog';
      return state;
    };
    expect(getCoastalEnclaveCandidates(makeClaimed())).toHaveLength(1);

    const visible = makeClaimed();
    owned(owned(visible.civilizations, 'player'), 'visibility').tiles['5,5'] = 'visible';
    expect(getCoastalEnclaveCandidates(visible)).toHaveLength(0);

    const nearCity = makeClaimed();
    addCity(nearCity, 'city-near', 'player', { q: 8, r: 5 });
    expect(getCoastalEnclaveCandidates(nearCity)).toHaveLength(0);

    const guarded = makeClaimed();
    addCombatUnit(guarded, 'guard', 'player', { q: 7, r: 5 });
    expect(getCoastalEnclaveCandidates(guarded)).toHaveLength(0);

    const noWater = makeClaimed();
    delete owned(noWater, 'map').tiles['5,4'];
    expect(getCoastalEnclaveCandidates(noWater)).toHaveLength(0);

    const illegalTerrain = makeClaimed();
    fixtureValue(owned(illegalTerrain, 'map').tiles['5,5']).terrain = 'mountain';
    expect(getCoastalEnclaveCandidates(illegalTerrain)).toHaveLength(0);
  });

  it('applies city, headquarters, combat-unit, and occupancy exclusions to flotillas', () => {
    const state = stateWithMap(mapWith([[6, 6, 'ocean'], [10, 10, 'ocean']]));
    addCity(state, 'far-city', 'player', { q: 0, r: 0 });
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', {
      kind: 'coastal-enclave', position: { q: 0, r: 10 }, integrity: 100, maxIntegrity: 100,
    });
    addCombatUnit(state, 'patrol', 'player', { q: 10, r: 9 });
    state.units.occupied = { ...fixtureValue(state.units.patrol), id: 'occupied', owner: 'pirate-1', position: { q: 6, r: 6 } };
    expect(getFlotillaCandidates(state)).toEqual([]);
  });

  it('uses wrap-aware distance at the east and west edges', () => {
    const wrapped = stateWithMap(mapWith([[0, 5, 'plains'], [0, 4, 'coast']], 10, 10, true));
    addCity(wrapped, 'edge-city', 'player', { q: 9, r: 5 });
    expect(getCoastalEnclaveCandidates(wrapped)).toHaveLength(0);

    const unwrapped = stateWithMap(mapWith([[0, 5, 'plains'], [0, 4, 'coast']], 10, 10, false));
    addCity(unwrapped, 'edge-city', 'player', { q: 9, r: 5 });
    expect(getCoastalEnclaveCandidates(unwrapped)).toHaveLength(1);
  });

  it('records eight-round suppression in an eight-hex region and lowers local score', () => {
    const state = stateWithMap(mapWith([
      [3, 3, 'plains'], [3, 2, 'coast'], [10, 10, 'plains'], [10, 9, 'coast'],
    ], 20, 20));
    state.turn = 30;
    const before = getCoastalEnclaveCandidates(state);
    const next = applyRegionalSuppression(state, { q: 3, r: 3 }, 30);
    expect(next.pirates!.pressure.suppression).toContainEqual({
      regionKey: '3,3', amount: 8, expiresAfterRound: 38,
    });
    const after = getCoastalEnclaveCandidates(next);
    expect(after.find(candidate => candidate.position.q === 3)!.score)
      .toBeLessThan(before.find(candidate => candidate.position.q === 3)!.score);
    expect(after.find(candidate => candidate.position.q === 10)!.score)
      .toBe(before.find(candidate => candidate.position.q === 10)!.score);
  });

  it('excludes an existing enclave anchor and prefers coast without nearby major combat units', () => {
    const state = stateWithMap(mapWith([
      [3, 3, 'plains'], [3, 2, 'coast'], [10, 10, 'plains'], [10, 9, 'coast'],
    ], 20, 20));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', {
      kind: 'coastal-enclave', position: { q: 3, r: 3 }, integrity: 100, maxIntegrity: 100,
    });
    const unguardedScore = getCoastalEnclaveCandidates(state)
      .find(candidate => candidate.position.q === 10)!.score;
    addCombatUnit(state, 'nearby-patrol', 'player', { q: 8, r: 10 });

    const candidates = getCoastalEnclaveCandidates(state);
    expect(candidates.some(candidate => candidate.position.q === 3 && candidate.position.r === 3)).toBe(false);
    expect(candidates.find(candidate => candidate.position.q === 10)!.score).toBeLessThan(unguardedScore);
  });
});

describe('pirate spawn selection and creation', () => {
  it('seeds imprecise rumor intel for the owner of a covert claimed-coast enclave', () => {
    const state = stateWithMap(mapWith([
      [5, 5, 'plains', 'player'], [5, 4, 'coast'], [6, 4, 'coast'],
    ]));
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['5,5'] = 'fog';
    const plan = choosePirateSpawn(state, 'covert-rumor');
    expect(plan).toMatchObject({ habitat: 'coastal-enclave', covertOwnerId: 'player' });

    const spawned = spawnPirateFaction(state, plan!, new EventBus(), 'covert-rumor');
    const factionId = Object.keys(spawned.pirates!.factions)[0]!;
    const intel = fixtureValue(spawned.pirates!.intelByCiv.player)[factionId];

    expect(intel).toMatchObject({ level: 'rumor', factionId, discoveredRound: state.turn });
    expect(fixtureValue(intel).approximateRegion?.radius).toBeGreaterThan(0);
    expect(fixtureValue(intel).approximateRegion?.center).not.toEqual(plan!.position);
    expect(fixtureValue(intel).lastKnownHeadquarters).toBeUndefined();
  });

  it('enforces map faction caps, the two-flotilla cap, and Stage 1 enclave-only spawning', () => {
    const state = stateWithMap(mapWith([
      [3, 3, 'plains'], [3, 2, 'coast'], [4, 2, 'coast'], [4, 3, 'coast'],
      [8, 8, 'ocean'], [8, 7, 'ocean'], [9, 8, 'ocean'],
    ], 12, 12), 'large');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    for (const seed of Array.from({ length: 20 }, (_, index) => `stage-1-${index}`)) {
      expect(choosePirateSpawn(state, seed)?.habitat).toBe('coastal-enclave');
    }

    owned(owned(state.civilizations, 'player'), 'techState').completed.push('navigation');
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', { kind: 'deep-sea-flotilla', flagshipUnitId: 'f1', relocation: { planned: null, lastRelocatedRound: null } });
    ownedPirates(state).factions['pirate-2'] = faction('pirate-2', { kind: 'deep-sea-flotilla', flagshipUnitId: 'f2', relocation: { planned: null, lastRelocatedRound: null } });
    for (const seed of Array.from({ length: 20 }, (_, index) => `flotilla-cap-${index}`)) {
      expect(choosePirateSpawn(state, seed)?.habitat).toBe('coastal-enclave');
    }

    ownedPirates(state).factions['pirate-3'] = faction('pirate-3', { kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100 });
    owned(state, 'settings').mapSize = 'small';
    expect(choosePirateSpawn(state, 'small-cap')).toBeNull();
  });

  it('raises no deep-sea flotilla in the corsair era: its coast-only hulls could not sail open ocean', () => {
    const state = stateWithMap(mapWith([
      [3, 3, 'plains'], [3, 2, 'coast'], [4, 2, 'coast'], [4, 3, 'coast'],
      [8, 8, 'ocean'], [8, 7, 'ocean'], [9, 8, 'ocean'], [7, 9, 'ocean'],
    ], 12, 12), 'large');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation'];
    const habitats = Array.from({ length: 60 }, (_, index) => choosePirateSpawn(state, `corsair-era-${index}`)?.habitat);
    expect(new Set(habitats)).toEqual(new Set(['coastal-enclave']));
  });

  it('uses a stable 3:2 habitat weighting from the frigate era (Stage 3) onward', () => {
    const state = stateWithMap(mapWith([
      [3, 3, 'plains'], [3, 2, 'coast'], [4, 2, 'coast'], [4, 3, 'coast'],
      [8, 8, 'ocean'], [8, 7, 'ocean'], [9, 8, 'ocean'], [7, 9, 'ocean'],
    ], 12, 12), 'large');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation', 'triremes'];
    const first = choosePirateSpawn(state, 'stable-habitat');
    expect(choosePirateSpawn(state, 'stable-habitat')).toEqual(first);
    const habitats = Array.from({ length: 200 }, (_, index) => choosePirateSpawn(state, `habitat-${index}`)?.habitat);
    const enclaveCount = habitats.filter(kind => kind === 'coastal-enclave').length;
    expect(enclaveCount).toBeGreaterThanOrEqual(105);
    expect(enclaveCount).toBeLessThanOrEqual(135);
  });

  it('launches every ship on water its hull can sail: flotillas are all ocean-going, havens mix', () => {
    // A haven with both coastal and open water around it, and deep ocean for flotillas.
    const entries: Array<[number, number, GameMap['tiles'][string]['terrain']]> = [];
    for (let q = 0; q < 14; q++) {
      for (let r = 0; r < 14; r++) entries.push([q, r, 'ocean']);
    }
    const land = [[3, 3], [4, 3], [3, 4]];
    const terrainAt = new Map(entries.map(([q, r, terrain]) => [`${q},${r}`, terrain]));
    for (const [q, r] of land) terrainAt.set(`${q},${r}`, 'plains');
    for (const [q, r] of land) {
      for (const [dq, dr] of [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]]) {
        const key = `${fixtureValue(q) + fixtureValue(dq)},${fixtureValue(r) + fixtureValue(dr)}`;
        if (terrainAt.get(key) === 'ocean') terrainAt.set(key, 'coast');
      }
    }
    const state = stateWithMap(mapWith([...terrainAt].map(([key, terrain]) => {
      const [q, r] = key.split(',').map(Number);
      return [fixtureValue(q), fixtureValue(r), terrain];
    }), 14, 14), 'large');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation', 'triremes', 'caravels'];

    let flotillas = 0;
    let havens = 0;
    for (let index = 0; index < 80; index++) {
      const plan = choosePirateSpawn(state, `hull-water-${index}`);
      if (!plan) continue;
      plan.fleet.forEach((hull, ship) => {
        const terrain = fixtureValue(state.map.tiles[`${fixtureValue(plan.unitPositions[ship]).q},${fixtureValue(plan.unitPositions[ship]).r}`]).terrain;
        expect(canPirateHullSail(hull, terrain), `${plan.habitat} ${hull} on ${terrain}`).toBe(true);
      });
      if (plan.habitat === 'deep-sea-flotilla') {
        flotillas++;
        expect(plan.fleet.every(hull => canPirateHullSail(hull, 'ocean'))).toBe(true);
      } else {
        havens++;
      }
      const spawned = spawnPirateFaction(state, plan, new EventBus(), `hull-water-${index}`);
      expect(Object.keys(spawned.pirates!.factions)).toHaveLength(1);
    }
    expect(flotillas).toBeGreaterThan(0);
    expect(havens).toBeGreaterThan(0);
  });

  it('allocates a distinct faction and units, keeps them out of civ rosters, and emits typed events', () => {
    const state = stateWithMap(ENCLAVE_MAP);
    state.turn = 10;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    const bus = new EventBus();
    const created: string[] = [];
    let spawned: { factionId: string; headquartersKind: string } | null = null;
    bus.on('unit:created', event => created.push(event.unit.id));
    bus.on('pirate:faction-spawned', event => { spawned = event; });

    const activated = processPirateEcology(state, bus, 'create-faction');
    const next = processPirateEcology({ ...activated, turn: 14 }, bus, 'create-faction');
    const pirate = next.pirates!.factions['pirate-1'];

    expect(pirate).toMatchObject({ id: 'pirate-1', spawnedRound: 14, behavior: 'patrolling', maritimeStage: 1 });
    expect(next.idCounters.nextPirateFactionId).toBe(2);
    expect(created).toEqual(fixtureValue(pirate).shipIds);
    expect(spawned).toMatchObject({ factionId: 'pirate-1', headquartersKind: 'coastal-enclave' });
    expect(fixtureValue(pirate).shipIds.every(id => next.units[id]?.owner === 'pirate-1')).toBe(true);
    expect(Object.values(next.civilizations).flatMap(civ => civ.units).some(id => fixtureValue(pirate).shipIds.includes(id))).toBe(false);
    expect(new Set(fixtureValue(pirate).shipIds.map(id => `${fixtureValue(next.units[id]).position.q},${fixtureValue(next.units[id]).position.r}`)).size).toBe(fixtureValue(pirate).shipIds.length);
  });

  it('revalidates stale spawn plans and does not consume IDs or emit events on failure', () => {
    const state = stateWithMap(ENCLAVE_MAP);
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    const plan = choosePirateSpawn(state, 'stale-plan')!;
    addCombatUnit(state, 'late-arrival', 'player', fixtureValue(plan.unitPositions[0]));
    const bus = new EventBus();
    const created: string[] = [];
    bus.on('unit:created', event => created.push(event.unit.id));

    const next = spawnPirateFaction(state, plan, bus);
    expect(next).toBe(state);
    expect(next.idCounters.nextPirateFactionId).toBe(1);
    expect(created).toEqual([]);

    const emptyFleet = spawnPirateFaction(state, {
      ...plan, fleet: [], unitPositions: [],
    }, bus);
    expect(emptyFleet).toBe(state);
  });

  it('assigns deterministic distinct names to concurrently active factions', () => {
    const state = stateWithMap(mapWith([
      [3, 3, 'plains'], [3, 2, 'coast'], [4, 2, 'coast'], [4, 3, 'coast'],
      [12, 12, 'plains'], [12, 11, 'coast'], [13, 11, 'coast'], [13, 12, 'coast'],
    ], 20, 20), 'large');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    const firstPlan = choosePirateSpawn(state, 'first-name')!;
    const first = spawnPirateFaction(state, firstPlan, new EventBus());
    const secondPlan = choosePirateSpawn(first, 'second-name')!;
    const second = spawnPirateFaction(first, secondPlan, new EventBus());

    expect(fixtureValue(second.pirates!.factions['pirate-1']).name)
      .not.toBe(fixtureValue(second.pirates!.factions['pirate-2']).name);
  });

  it('ignores dead/air-based units, eliminated civs, and inactive trade routes in pressure and candidate checks', () => {
    const state = stateWithMap(mapWith([
      [0, 0, 'plains'], [0, 1, 'coast'],
      [6, 6, 'ocean'], [10, 10, 'ocean'],
    ], 14, 14));
    addCity(state, 'c1', 'player', { q: 0, r: 0 });
    addCity(state, 'c2', 'ai-1', { q: 1, r: 0 });
    state.marketplace = {
      tradeRoutes: [
        { id: 'r-paused', fromCityId: 'c1', toCityId: 'c2', goldPerTrip: 5, turnsPerTrip: 2, paused: true },
        { id: 'r-cancel', fromCityId: 'c1', toCityId: 'c2', goldPerTrip: 5, turnsPerTrip: 2, cancelPending: true },
        { id: 'r-lost', fromCityId: 'c1', toCityId: 'c2', goldPerTrip: 5, turnsPerTrip: 2, endpointLost: true },
      ],
    };
    const baseline = calculatePiratePressureGain(state, 1);
    owned(state.civilizations, 'player').isEliminated = true;
    expect(calculatePiratePressureGain(state, 1)).toBe(baseline);

    const flotillaState = stateWithMap(mapWith([[6, 6, 'ocean']]));
    addCombatUnit(flotillaState, 'dead-ship', 'player', { q: 6, r: 6 });
    owned(flotillaState.units, 'dead-ship').health = 0;
    addCombatUnit(flotillaState, 'based-plane', 'player', { q: 6, r: 6 });
    owned(flotillaState.units, 'based-plane').airBase = { kind: 'city', cityId: 'c1' };
    addCombatUnit(flotillaState, 'inf-ship', 'player', { q: 6, r: 6 });
    owned(flotillaState.units, 'inf-ship').health = Number.POSITIVE_INFINITY;
    expect(getFlotillaCandidates(flotillaState).map(c => c.position)).toEqual([{ q: 6, r: 6 }]);
  });

  it('ignores non-finite and negative suppression amounts when scoring enclave candidates', () => {
    const state = stateWithMap(mapWith([[3, 3, 'plains'], [3, 2, 'coast']], 12, 12));
    state.turn = 10;
    const baseline = getCoastalEnclaveCandidates(state)[0]!.score;
    ownedPirates(state).pressure.suppression = [
      { regionKey: '3,3', amount: Number.NaN, expiresAfterRound: 20 },
      { regionKey: '3,3', amount: -50, expiresAfterRound: 20 },
    ];
    expect(getCoastalEnclaveCandidates(state)[0]!.score).toBe(baseline);
  });

  it('prunes suppression records with non-finite expiresAfterRound during ecology turns', () => {
    const state = stateWithMap(ENCLAVE_MAP);
    state.turn = 10;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    ownedPirates(state).activatedTurn = 5;
    ownedPirates(state).nextSpawnCheckTurn = 20;
    ownedPirates(state).pressure.suppression = [
      { regionKey: '3,3', amount: 10, expiresAfterRound: Number.POSITIVE_INFINITY },
      { regionKey: '4,4', amount: 10, expiresAfterRound: Number.NaN },
      { regionKey: '5,5', amount: 10, expiresAfterRound: 15 },
    ];
    const next = processPirateEcology(state, new EventBus(), 'prune-non-finite-suppression');
    expect(next.pirates!.pressure.suppression.map(r => r.regionKey)).toEqual(['5,5']);
  });

  it('ignores eliminated civilizations when computing getPirateMaritimeStage', () => {
    const state = stateWithMap(ENCLAVE_MAP);
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['ironclad-warships'];
    expect(getPirateMaritimeStage(state)).toBe(5);
    owned(state.civilizations, 'ai-1').isEliminated = true;
    expect(getPirateMaritimeStage(state)).toBe(1);
  });

  it('resolves local pirate stage from nearby threatened civs rather than a distant Era 13 leader (#2333 F4)', () => {
    const state = stateWithMap(mapWith([
      [2, 2, 'plains'], [2, 1, 'coast'],
      [30, 2, 'plains'], [30, 1, 'coast'],
    ], 40, 10));
    addCity(state, 'local-port', 'player', { q: 2, r: 2 });
    addCity(state, 'distant-leader', 'ai-1', { q: 30, r: 2 });
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'navigation', 'triremes'];
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = [
      'galleys', 'navigation', 'triremes', 'frigate-construction', 'ironclad-warships',
      'naval-armor', 'dreadnought-construction', 'carrier-warfare', 'ocean-robotics',
    ];

    expect(getPirateMaritimeStage(state)).toBe(9);
    expect(getLocalPirateMaritimeStage(state, { q: 5, r: 2 })).toBe(3);
    expect(getLocalPirateMaritimeStage(state, { q: 28, r: 2 })).toBe(9);
    expect(getLocalPirateMaritimeStage(state, { q: 28, r: 2 }, 'player')).toBe(3);
  });

  it('does not activate pirates from an eliminated civilization holding galleys', () => {
    const state = stateWithMap(ENCLAVE_MAP);
    state.turn = 25;
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['galleys'];
    owned(state.civilizations, 'ai-1').isEliminated = true;
    const next = processPirateEcology(state, new EventBus(), 'elim-activation-seed');
    expect(next.pirates?.activatedTurn).toBeNull();
  });

  it('returns unchanged state when state.turn is non-finite in processPirateEcology', () => {
    const state = stateWithMap(ENCLAVE_MAP);
    state.turn = Number.NaN;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys'];
    const next = processPirateEcology(state, new EventBus(), 'nan-turn-seed');
    expect(next).toBe(state);
    expect(next.pirates?.activatedTurn).toBeNull();
  });
});
