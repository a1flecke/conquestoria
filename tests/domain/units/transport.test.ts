import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { City, GameMap, GameState, HexCoord, HexTile, Unit } from '@/core/types';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { hexKey } from '@/kernel/hex-utils';
import { BLOCKING_MAP_ENTITY_MESSAGES } from '@/domain/units/movement-legality.queries';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import {
  canLoadUnitOntoTransport,
  canUnloadUnitFromTransport,
  getTransportCargoUsed,
  getUnloadDestinations,
} from '@/domain/units/transport.queries';
import { detachCargoForEmbarkedAssault, loadUnitOntoTransport, unloadUnitFromTransport } from '@/domain/units/transport.commands';
import { getEmbarkedAssaultTarget } from '@/domain/combat/attack-targeting.queries';
import { assertAirBaseIntegrity, assertCargoReciprocity } from '../../helpers/save-state-invariants';
import { commitTreatyAgreement, breakTreaty } from '@/domain/diplomacy/diplomacy-treaties.commands';
import { canClaimTile } from '@/domain/cities/territory-claims.queries';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

function tile(coord: HexCoord, terrain: HexTile['terrain'] = 'grassland', owner: string | null = null): Draft<HexTile> {
  return {
    coord,
    terrain,
    elevation: terrain === 'mountain' ? 'mountain' : 'lowland',
    resource: null,
    improvement: 'none',
    owner,
    improvementTurnsLeft: 0,
    hasRiver: false,
    wonder: null,
  };
}

function unit(overrides: Partial<Unit>): Unit {
  return {
    id: 'unit-1',
    type: 'warrior',
    owner: 'player',
    position: { q: 0, r: 0 },
    movementPointsLeft: 2,
    health: 100,
    experience: 0,
    hasMoved: false,
    hasActed: false,
    isResting: false,
    ...overrides,
  };
}

function city(overrides: Partial<City>): City {
  return {
    id: 'city-1',
    name: 'Harbor',
    owner: 'player',
    position: { q: 0, r: 0 },
    population: 1,
    food: 0,
    foodNeeded: 20,
    buildings: [],
    productionQueue: [],
    productionProgress: 0,
    ownedTiles: [{ q: 0, r: 0 }],
    workedTiles: [],
    focus: 'balanced',
    maturity: 'outpost',
    unrestLevel: 0,
    unrestTurns: 0,
    spyUnrestBonus: 0,
    ...overrides,
  };
}

function state(overrides: Partial<WorkingState> = {}): WorkingState {
  const map: Draft<GameMap> = {
    width: 5,
    height: 5,
    wrapsHorizontally: false,
    rivers: [],
    tiles: {
      '0,0': tile({ q: 0, r: 0 }, 'grassland', 'player'),
      '1,0': tile({ q: 1, r: 0 }, 'coast'),
      '0,1': tile({ q: 0, r: 1 }, 'grassland', 'player'),
      '1,-1': tile({ q: 1, r: -1 }, 'grassland', 'player'),
      '2,-1': tile({ q: 2, r: -1 }, 'coast'),
    },
  };

  const warrior = unit({ id: 'warrior-1', type: 'warrior', position: { q: 0, r: 0 } });
  const worker = unit({ id: 'worker-1', type: 'worker', position: { q: 0, r: 0 } });
  const transport = unit({
    id: 'transport-1',
    type: 'transport',
    position: { q: 1, r: 0 },
    movementPointsLeft: 3,
    cargoUnitIds: [],
  });

  return {
    turn: 1,
    era: 1,
    gameId: 'transport-test',
    currentPlayer: 'player',
    gameOver: false,
    winner: null,
    map,
    units: {
      [warrior.id]: warrior,
      [worker.id]: worker,
      [transport.id]: transport,
    },
    cities: { 'city-1': city({}) },
    civilizations: {
      player: {
        id: 'player',
        name: 'Player',
        color: '#4a90d9',
        isHuman: true,
        civType: 'generic',
        cities: ['city-1'],
        units: [warrior.id, worker.id, transport.id],
        techState: { completed: ['galleys'], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} as any },
        gold: 0,
        visibility: { tiles: {} },
        knownCivilizations: [],
        score: 0,
        diplomacy: createDiplomacyState(['player'], 'player'),
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'welcome', completedSteps: [] },
    settings: {
      mapSize: 'small',
      soundEnabled: true,
      musicEnabled: true,
      musicVolume: 0.5,
      sfxVolume: 0.7,
      tutorialEnabled: false,
      advisorsEnabled: {} as any,
      councilTalkLevel: 'normal',
    },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [] },
    legendaryWonderIntel: {},
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    pendingDiplomacyRequests: [],
    ...overrides,
  };
}

describe('transport system', () => {
  it('allows cargo to attack a visible adjacent coastal defender from its transport', () => {
    const start = state();
    const transport = start.units['transport-1']!;
    const cargo = {
      ...start.units['warrior-1']!,
      position: { ...transport.position },
      transportId: transport.id,
    };
    const defender = unit({ id: 'enemy-1', owner: 'ai-1', position: { q: 1, r: -1 } });
    start.units = {
      ...start.units,
      [transport.id]: { ...transport, cargoUnitIds: [cargo.id] },
      [cargo.id]: cargo,
      [defender.id]: defender,
    };
    start.civilizations['ai-1'] = {
      ...fixtureValue(start.civilizations.player),
      id: 'ai-1',
      name: 'AI',
      isHuman: false,
      units: [defender.id],
      diplomacy: createDiplomacyState(['player', 'ai-1'], 'ai-1'),
    };
    ownedDiplomacy(owned(start.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(start.civilizations, 'ai-1')).atWarWith = ['player'];
    owned(owned(start.civilizations, 'player'), 'visibility').tiles = { '1,-1': 'visible' };

    expect(getEmbarkedAssaultTarget(start, cargo.id, defender.position, { viewerId: 'player' }))
      .toMatchObject({ ok: true, targetType: 'unit', targetUnitId: defender.id, transportId: transport.id });
  });

  it('detaches embarked cargo without spending its action before combat resolves', () => {
    const start = state();
    const transport = start.units['transport-1']!;
    const cargo = {
      ...start.units['warrior-1']!,
      position: { ...transport.position },
      transportId: transport.id,
    };
    start.units = {
      ...start.units,
      [transport.id]: { ...transport, cargoUnitIds: [cargo.id] },
      [cargo.id]: cargo,
    };

    const result = detachCargoForEmbarkedAssault(start, cargo.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.units[transport.id]!.cargoUnitIds).toEqual([]);
    expect(result.attacker.transportId).toBeUndefined();
    expect(result.attacker.position).toEqual(transport.position);
    expect(result.attacker.hasActed).toBe(false);
  });

  it('loads a friendly land unit without consuming the transport turn', () => {
    const start = state();

    const result = loadUnitOntoTransport(start, 'warrior-1', 'transport-1');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.units['transport-1']).toMatchObject({
      movementPointsLeft: 3,
      hasMoved: false,
      hasActed: false,
      cargoUnitIds: ['warrior-1'],
    });
    expect(result.state.units['warrior-1']).toMatchObject({
      transportId: 'transport-1',
      position: { q: 1, r: 0 },
      hasMoved: true,
      hasActed: true,
      movementPointsLeft: 0,
    });
  });

  it('boards a transport on the same tile only in a friendly coastal city', () => {
    const s = state();
    const hull = owned(s.units, 'transport-1');
    const rider = fixtureValue(s.units['warrior-1']);
    hull.position = rider.position;
    const check = () => canLoadUnitOntoTransport(s, rider.id, hull.id);
    const port = owned(s.cities, 'city-1');
    port.owner = 'rival';
    expect(check()).toMatchObject({ ok: false, reason: 'not-adjacent-to-shore' });
    port.owner = rider.owner;
    const water = fixtureValue(owned(s, 'map').tiles['1,0']);
    water.terrain = 'grassland';
    expect(check()).toMatchObject({ ok: false, reason: 'not-adjacent-to-shore' });
    water.terrain = 'coast';
    expect(check()).toEqual({ ok: true });
    const loaded = loadUnitOntoTransport(s, rider.id, hull.id);
    expect(loaded.ok).toBe(true);
    expect(loaded.state.units[rider.id]?.transportId).toBe(hull.id);
    assertCargoReciprocity(loaded.state);
    assertAirBaseIntegrity(loaded.state);
  });

  it('rejects cargo that would exceed transport capacity', () => {
    // Transport now has capacity=2 (2 infantry slots). Fill both, then a third fails.
    const start = state();
    // Add a second adjacent land unit so we can fill the hold
    const scout = { ...fixtureValue(start.units['worker-1']), id: 'scout-1', type: 'scout' as const };
    start.units['scout-1'] = scout;

    const step1 = loadUnitOntoTransport(start, 'warrior-1', 'transport-1');
    expect(step1.ok).toBe(true);
    if (!step1.ok) return;
    expect(getTransportCargoUsed(step1.state, 'transport-1')).toBe(1);

    const step2 = loadUnitOntoTransport(step1.state, 'worker-1', 'transport-1');
    expect(step2.ok).toBe(true);
    if (!step2.ok) return;
    expect(getTransportCargoUsed(step2.state, 'transport-1')).toBe(2);

    // Hold is now full (2/2); third unit must be rejected
    const result = canLoadUnitOntoTransport(step2.state, 'scout-1', 'transport-1');
    expect(result).toEqual({ ok: false, reason: 'no-capacity', message: 'No room on this Transport' });
  });

  it('a great_general can load onto a transport like any other land unit (#544 MR3)', () => {
    const start = state();
    start.units['general-1'] = unit({ id: 'general-1', type: 'great_general', position: { q: 0, r: 0 } });

    const result = canLoadUnitOntoTransport(start, 'general-1', 'transport-1');

    expect(result).toEqual({ ok: true });
  });

  it('rejects loading a land unit that has no action left', () => {
    const start = state();
    start.units['warrior-1'] = {
      ...fixtureValue(start.units['warrior-1']),
      hasActed: true,
      movementPointsLeft: 0,
    };

    const result = canLoadUnitOntoTransport(start, 'warrior-1', 'transport-1');

    expect(result).toEqual({ ok: false, reason: 'no-action', message: 'Unit needs movement left to load' });
  });

  it('unloads cargo onto an adjacent passable unoccupied land tile', () => {
    const loaded = loadUnitOntoTransport(state(), 'warrior-1', 'transport-1');
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const readyState = {
      ...loaded.state,
      units: {
        ...loaded.state.units,
        'warrior-1': {
          ...fixtureValue(loaded.state.units['warrior-1']),
          hasMoved: false,
          hasActed: false,
          movementPointsLeft: 2,
        },
      },
    };
    const destinations = getUnloadDestinations(readyState, 'transport-1', 'warrior-1').map(hexKey);
    expect(destinations).toContain('0,1');

    const result = unloadUnitFromTransport(readyState, 'transport-1', 'warrior-1', { q: 0, r: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.units['transport-1']?.cargoUnitIds).toEqual([]);
    expect(result.state.units['transport-1']).toMatchObject({ movementPointsLeft: 3, hasMoved: false, hasActed: false });
    expect(result.state.units['warrior-1']?.transportId).toBeUndefined();
    expect(result.state.units['warrior-1']).toMatchObject({
      position: { q: 0, r: 1 },
      hasMoved: true,
      hasActed: false,
      movementPointsLeft: 1,
    });
  });

  it('contested or hostile disembarkation still ends the unit turn (#1941)', () => {
    const base = state();
    base.civilizations['ai-1'] = {
      ...fixtureValue(base.civilizations.player),
      id: 'ai-1',
      name: 'Rival',
      cities: [],
      units: ['enemy-1'],
      diplomacy: { ...createDiplomacyState(['player', 'ai-1'], 'ai-1'), atWarWith: ['player'] },
    };
    ownedDiplomacy(owned(base.civilizations, 'player')).atWarWith = ['ai-1'];

    const loaded = loadUnitOntoTransport(base, 'warrior-1', 'transport-1');
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    // 1. Adjacent hostile unit makes the landing contested -> burns remaining MP & ends turn
    const contestedState: GameState = {
      ...loaded.state,
      units: {
        ...loaded.state.units,
        'warrior-1': { ...loaded.state.units['warrior-1']!, hasMoved: false, hasActed: false, movementPointsLeft: 2 },
        'enemy-1': unit({ id: 'enemy-1', owner: 'ai-1', position: { q: 0, r: 0 } }),
      },
    };
    const contestedResult = unloadUnitFromTransport(contestedState, 'transport-1', 'warrior-1', { q: 0, r: 1 });
    expect(contestedResult.ok).toBe(true);
    if (!contestedResult.ok) return;
    expect(contestedResult.state.units['warrior-1']).toMatchObject({
      position: { q: 0, r: 1 },
      hasMoved: true,
      hasActed: true,
      movementPointsLeft: 0,
    });

    // 2. Hostile territory at war -> burns remaining MP & ends turn
    const hostileTerritoryState: GameState = {
      ...loaded.state,
      map: {
        ...loaded.state.map,
        tiles: {
          ...loaded.state.map.tiles,
          '0,1': tile({ q: 0, r: 1 }, 'grassland', 'ai-1'),
        },
      },
      units: {
        ...loaded.state.units,
        'warrior-1': { ...loaded.state.units['warrior-1']!, hasMoved: false, hasActed: false, movementPointsLeft: 2 },
      },
    };
    const hostileResult = unloadUnitFromTransport(hostileTerritoryState, 'transport-1', 'warrior-1', { q: 0, r: 1 });
    expect(hostileResult.ok).toBe(true);
    if (!hostileResult.ok) return;
    expect(hostileResult.state.units['warrior-1']).toMatchObject({
      position: { q: 0, r: 1 },
      hasMoved: true,
      hasActed: true,
      movementPointsLeft: 0,
    });
  });

  it('scales transport movement and vision across eras (#1941)', () => {
    expect(UNIT_DEFINITIONS.transport).toMatchObject({ movementPoints: 3, visionRange: 2 });
    expect(UNIT_DEFINITIONS.carrack).toMatchObject({ movementPoints: 4, visionRange: 2 });
    expect(UNIT_DEFINITIONS.galleon).toMatchObject({ movementPoints: 4, visionRange: 3 });
    expect(UNIT_DEFINITIONS.steamship).toMatchObject({ movementPoints: 5, visionRange: 3 });
    expect(UNIT_DEFINITIONS.troop_transport).toMatchObject({ movementPoints: 6, visionRange: 3 });
  });

  it('rejects same-turn unload after the cargo spent its action loading', () => {
    const loaded = loadUnitOntoTransport(state(), 'warrior-1', 'transport-1');
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    expect(getUnloadDestinations(loaded.state, 'transport-1', 'warrior-1')).toEqual([]);
    expect(unloadUnitFromTransport(loaded.state, 'transport-1', 'warrior-1', { q: 0, r: 1 })).toMatchObject({
      ok: false,
      reason: 'no-action',
    });
  });

  it('loads from a coastal city across the horizontal map wrap', () => {
    const start = state();
    start.map = {
      ...start.map,
      wrapsHorizontally: true,
      tiles: {
        '0,0': tile({ q: 0, r: 0 }, 'grassland', 'player'),
        '4,0': tile({ q: 4, r: 0 }, 'coast'),
      },
    };
    start.units['transport-1'] = {
      ...fixtureValue(start.units['transport-1']),
      position: { q: 4, r: 0 },
    };
    delete start.units['worker-1'];
    owned(start.civilizations, 'player').units = fixtureValue(start.civilizations.player).units.filter(unitId => unitId !== 'worker-1');
    start.cities['city-1'] = city({ position: { q: 0, r: 0 }, ownedTiles: [{ q: 0, r: 0 }] });

    const result = loadUnitOntoTransport(start, 'warrior-1', 'transport-1');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.units['warrior-1']).toMatchObject({
      transportId: 'transport-1',
      position: { q: 4, r: 0 },
    });
  });

  it('unloads cargo onto wrapped adjacent land', () => {
    const start = state();
    start.map = {
      ...start.map,
      wrapsHorizontally: true,
      tiles: {
        '0,0': tile({ q: 0, r: 0 }, 'grassland', 'player'),
        '4,0': tile({ q: 4, r: 0 }, 'coast'),
      },
    };
    start.units['transport-1'] = {
      ...fixtureValue(start.units['transport-1']),
      position: { q: 4, r: 0 },
    };
    delete start.units['worker-1'];
    owned(start.civilizations, 'player').units = fixtureValue(start.civilizations.player).units.filter(unitId => unitId !== 'worker-1');
    start.cities['city-1'] = city({ position: { q: 0, r: 0 }, ownedTiles: [{ q: 0, r: 0 }] });
    const loaded = loadUnitOntoTransport(start, 'warrior-1', 'transport-1');
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const readyState = {
      ...loaded.state,
      units: {
        ...loaded.state.units,
        'warrior-1': {
          ...fixtureValue(loaded.state.units['warrior-1']),
          hasMoved: false,
          hasActed: false,
          movementPointsLeft: 2,
        },
      },
    };

    expect(getUnloadDestinations(readyState, 'transport-1', 'warrior-1').map(hexKey)).toContain('0,0');
    const result = unloadUnitFromTransport(readyState, 'transport-1', 'warrior-1', { q: 0, r: 0 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.units['warrior-1']).toMatchObject({ position: { q: 0, r: 0 } });
  });

  // --- Gap 1: capacity tests for the 4 new transport types ---

  describe('capacity limits for all transport types', () => {
    function shipState(
      shipType: 'carrack' | 'galleon' | 'steamship' | 'troop_transport',
      preloadedCount: number,
    ): GameState {
      const base = state();
      const shipId = `${shipType}-1`;
      const cargoIds: string[] = [];
      const units: Record<string, Unit> = {};

      for (let i = 0; i < preloadedCount; i++) {
        const id = `cargo-${i}`;
        cargoIds.push(id);
        units[id] = unit({
          id, type: 'warrior', position: { q: 1, r: 0 },
          transportId: shipId, hasMoved: true, hasActed: true, movementPointsLeft: 0,
        });
      }
      units[shipId] = unit({ id: shipId, type: shipType, position: { q: 1, r: 0 }, movementPointsLeft: 3, cargoUnitIds: cargoIds });
      units['fill'] = unit({ id: 'fill', type: 'warrior', position: { q: 0, r: 0 } });
      units['over'] = unit({ id: 'over', type: 'warrior', position: { q: 0, r: 0 } });

      return {
        ...base,
        units,
        civilizations: {
          ...base.civilizations,
          player: { ...fixtureValue(base.civilizations.player), units: Object.keys(units) },
        },
      };
    }

    it.each([
      { shipType: 'carrack' as const, capacity: 3 },
      { shipType: 'galleon' as const, capacity: 4 },
      { shipType: 'steamship' as const, capacity: 5 },
      { shipType: 'troop_transport' as const, capacity: 6 },
    ])('$shipType accepts up to $capacity warrior slots and rejects one over cap', ({ shipType, capacity }) => {
      const s = shipState(shipType, capacity - 1);
      const shipId = `${shipType}-1`;

      expect(canLoadUnitOntoTransport(s, 'fill', shipId)).toEqual({ ok: true });

      const loaded = loadUnitOntoTransport(s, 'fill', shipId);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      expect(getTransportCargoUsed(loaded.state, shipId)).toBe(capacity);

      expect(canLoadUnitOntoTransport(loaded.state, 'over', shipId)).toEqual({
        ok: false,
        reason: 'no-capacity',
        message: 'No room on this Transport',
      });
    });
  });

  // --- Gap 2: multi-slot cargo tests ---

  it('cavalry (2 slots) + warrior (1 slot) fills carrack (cap 3); second warrior is rejected', () => {
    const base = state();
    const units: Record<string, Unit> = {
      'cavalry-1': unit({
        id: 'cavalry-1', type: 'cavalry', position: { q: 1, r: 0 },
        transportId: 'carrack-1', hasMoved: true, hasActed: true, movementPointsLeft: 0,
      }),
      'carrack-1': unit({ id: 'carrack-1', type: 'carrack', position: { q: 1, r: 0 }, movementPointsLeft: 3, cargoUnitIds: ['cavalry-1'] }),
      'warrior-a': unit({ id: 'warrior-a', type: 'warrior', position: { q: 0, r: 0 } }),
      'warrior-b': unit({ id: 'warrior-b', type: 'warrior', position: { q: 0, r: 0 } }),
    };
    const s = { ...base, units, civilizations: { ...base.civilizations, player: { ...fixtureValue(base.civilizations.player), units: Object.keys(units) } } };

    expect(getTransportCargoUsed(s, 'carrack-1')).toBe(2);

    const step1 = loadUnitOntoTransport(s, 'warrior-a', 'carrack-1');
    expect(step1.ok).toBe(true);
    if (!step1.ok) return;
    expect(getTransportCargoUsed(step1.state, 'carrack-1')).toBe(3);

    expect(canLoadUnitOntoTransport(step1.state, 'warrior-b', 'carrack-1')).toEqual({
      ok: false, reason: 'no-capacity', message: 'No room on this Transport',
    });
  });

  it('catapult (3 slots) on galleon (cap 4) uses 3 slots; cavalry (2 slots) is rejected with 1 slot remaining', () => {
    const base = state();
    const units: Record<string, Unit> = {
      'catapult-1': unit({
        id: 'catapult-1', type: 'catapult', position: { q: 1, r: 0 },
        transportId: 'galleon-1', hasMoved: true, hasActed: true, movementPointsLeft: 0,
      }),
      'galleon-1': unit({ id: 'galleon-1', type: 'galleon', position: { q: 1, r: 0 }, movementPointsLeft: 3, cargoUnitIds: ['catapult-1'] }),
      'cavalry-1': unit({ id: 'cavalry-1', type: 'cavalry', position: { q: 0, r: 0 } }),
    };
    const s = { ...base, units, civilizations: { ...base.civilizations, player: { ...fixtureValue(base.civilizations.player), units: Object.keys(units) } } };

    expect(getTransportCargoUsed(s, 'galleon-1')).toBe(3);

    expect(canLoadUnitOntoTransport(s, 'cavalry-1', 'galleon-1')).toEqual({
      ok: false, reason: 'no-capacity', message: 'No room on this Transport',
    });
  });

  it('troop_transport (cap 6) with two cavalry (4 slots total) rejects a catapult (3 slots; would be 7)', () => {
    const base = state();
    const units: Record<string, Unit> = {
      'cavalry-1': unit({
        id: 'cavalry-1', type: 'cavalry', position: { q: 1, r: 0 },
        transportId: 'troop_transport-1', hasMoved: true, hasActed: true, movementPointsLeft: 0,
      }),
      'cavalry-2': unit({
        id: 'cavalry-2', type: 'cavalry', position: { q: 1, r: 0 },
        transportId: 'troop_transport-1', hasMoved: true, hasActed: true, movementPointsLeft: 0,
      }),
      'troop_transport-1': unit({
        id: 'troop_transport-1', type: 'troop_transport', position: { q: 1, r: 0 },
        movementPointsLeft: 3, cargoUnitIds: ['cavalry-1', 'cavalry-2'],
      }),
      'catapult-1': unit({ id: 'catapult-1', type: 'catapult', position: { q: 0, r: 0 } }),
    };
    const s = { ...base, units, civilizations: { ...base.civilizations, player: { ...fixtureValue(base.civilizations.player), units: Object.keys(units) } } };

    expect(getTransportCargoUsed(s, 'troop_transport-1')).toBe(4);

    expect(canLoadUnitOntoTransport(s, 'catapult-1', 'troop_transport-1')).toEqual({
      ok: false, reason: 'no-capacity', message: 'No room on this Transport',
    });
  });

  it('transport (cap 2) accepts cavalry (2 slots) when empty; rejects cavalry after a warrior is aboard', () => {
    const base = state();

    const emptyUnits: Record<string, Unit> = {
      'transport-e': unit({ id: 'transport-e', type: 'transport', position: { q: 1, r: 0 }, movementPointsLeft: 3, cargoUnitIds: [] }),
      'cavalry-1': unit({ id: 'cavalry-1', type: 'cavalry', position: { q: 0, r: 0 } }),
    };
    const emptyState = {
      ...base,
      units: emptyUnits,
      civilizations: { ...base.civilizations, player: { ...fixtureValue(base.civilizations.player), units: Object.keys(emptyUnits) } },
    };
    expect(canLoadUnitOntoTransport(emptyState, 'cavalry-1', 'transport-e')).toEqual({ ok: true });

    const partialUnits: Record<string, Unit> = {
      'warrior-aboard': unit({
        id: 'warrior-aboard', type: 'warrior', position: { q: 1, r: 0 },
        transportId: 'transport-p', hasMoved: true, hasActed: true, movementPointsLeft: 0,
      }),
      'transport-p': unit({ id: 'transport-p', type: 'transport', position: { q: 1, r: 0 }, movementPointsLeft: 3, cargoUnitIds: ['warrior-aboard'] }),
      'cavalry-1': unit({ id: 'cavalry-1', type: 'cavalry', position: { q: 0, r: 0 } }),
    };
    const partialState = {
      ...base,
      units: partialUnits,
      civilizations: { ...base.civilizations, player: { ...fixtureValue(base.civilizations.player), units: Object.keys(partialUnits) } },
    };
    expect(getTransportCargoUsed(partialState, 'transport-p')).toBe(1);
    expect(canLoadUnitOntoTransport(partialState, 'cavalry-1', 'transport-p')).toEqual({
      ok: false, reason: 'no-capacity', message: 'No room on this Transport',
    });
  });

  // #970: transport unload legality must consult the canonical hostile-structure
  // query (getBlockingMapEntityAt), not just land + adjacency + unit occupancy.
  // Before this fix a Transport could disembark its cargo directly onto a
  // barbarian camp, a pirate coastal-enclave anchor, OR a foreign city -- all of
  // which ordinary ground movement blocks (#843 / #845 / #965).
  describe('#970 cannot unload cargo onto a hostile map structure', () => {
    // warrior-1 aboard transport-1 (at (1,0)) with its action available. (1,-1)
    // is an otherwise-legal adjacent land unload tile in the base fixture.
    function readyLoadedState(mutate: (s: WorkingState) => void = () => {}): GameState {
      const loaded = loadUnitOntoTransport(state(), 'warrior-1', 'transport-1');
      if (!loaded.ok) throw new Error('setup: expected load to succeed');
      const ready = workingStateOf({
        ...loaded.state,
        units: {
          ...loaded.state.units,
          'warrior-1': { ...loaded.state.units['warrior-1']!, hasMoved: false, hasActed: false, movementPointsLeft: 2 },
        },
      });
      mutate(ready);
      return ready;
    }

    it('rejects unload onto a barbarian camp with the barbarian-camp reason', () => {
      const ready = readyLoadedState(s => {
        s.barbarianCamps = { 'camp-1': { id: 'camp-1', position: { q: 1, r: -1 }, strength: 10, spawnCooldown: 3 } as any };
      });
      expect(getUnloadDestinations(ready, 'transport-1', 'warrior-1').map(hexKey)).not.toContain('1,-1');
      expect(unloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 1, r: -1 })).toMatchObject({
        ok: false, reason: 'barbarian-camp',
      });
    });

    it('rejects unload onto a pirate coastal-enclave anchor with the pirate-enclave reason', () => {
      const ready = readyLoadedState(s => {
        (s as any).pirates = { factions: { 'pirate-1': { id: 'pirate-1', headquarters: { kind: 'coastal-enclave', position: { q: 1, r: -1 }, integrity: 100, maxIntegrity: 100 } } } };
      });
      expect(getUnloadDestinations(ready, 'transport-1', 'warrior-1').map(hexKey)).not.toContain('1,-1');
      expect(unloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 1, r: -1 })).toMatchObject({
        ok: false, reason: 'pirate-enclave',
      });
    });

    it('rejects unload onto a foreign, unallied city with the foreign-city reason', () => {
      const ready = readyLoadedState(s => {
        owned(s, 'map').tiles['1,-1'] = draftOf(tile({ q: 1, r: -1 }, 'grassland', 'ai-1'));
        s.cities['city-2'] = city({ id: 'city-2', name: 'Foehaven', owner: 'ai-1', position: { q: 1, r: -1 }, ownedTiles: [{ q: 1, r: -1 }] });
        s.civilizations['ai-1'] = {
          ...fixtureValue(s.civilizations.player),
          id: 'ai-1', name: 'AI', isHuman: false, cities: ['city-2'], units: [],
          diplomacy: createDiplomacyState(['player', 'ai-1'], 'ai-1'),
        };
      });
      expect(getUnloadDestinations(ready, 'transport-1', 'warrior-1').map(hexKey)).not.toContain('1,-1');
      expect(unloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 1, r: -1 })).toMatchObject({
        ok: false, reason: 'foreign-city',
      });
    });

    it('still unloads onto a plain adjacent land tile when a camp sits on a different neighbor', () => {
      const ready = readyLoadedState(s => {
        s.barbarianCamps = { 'camp-1': { id: 'camp-1', position: { q: 1, r: -1 }, strength: 10, spawnCooldown: 3 } as any };
      });
      expect(getUnloadDestinations(ready, 'transport-1', 'warrior-1').map(hexKey)).toContain('0,1');
      expect(unloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 0, r: 1 }).ok).toBe(true);
    });

    it('preview and executor agree: every getUnloadDestinations tile passes canUnloadUnitFromTransport, and the camp tile passes neither', () => {
      const ready = readyLoadedState(s => {
        s.barbarianCamps = { 'camp-1': { id: 'camp-1', position: { q: 1, r: -1 }, strength: 10, spawnCooldown: 3 } as any };
      });
      for (const destination of getUnloadDestinations(ready, 'transport-1', 'warrior-1')) {
        expect(canUnloadUnitFromTransport(ready, 'transport-1', 'warrior-1', destination).ok).toBe(true);
      }
      expect(getUnloadDestinations(ready, 'transport-1', 'warrior-1').some(d => hexKey(d) === '1,-1')).toBe(false);
      expect(canUnloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 1, r: -1 }).ok).toBe(false);
    });

    // map-interaction-controller.ts surfaces `result.message` verbatim to the
    // player, so a denial without usable copy is a dead-end toast. Each blocker
    // must explain what to do instead, in the same words ordinary movement uses.
    it('gives the player actionable copy for each blocked unload, shared with ordinary movement', () => {
      const camp = readyLoadedState(s => {
        s.barbarianCamps = { 'camp-1': { id: 'camp-1', position: { q: 1, r: -1 }, strength: 10, spawnCooldown: 3 } as any };
      });
      const enclave = readyLoadedState(s => {
        (s as any).pirates = { factions: { 'pirate-1': { id: 'pirate-1', headquarters: { kind: 'coastal-enclave', position: { q: 1, r: -1 }, integrity: 100, maxIntegrity: 100 } } } };
      });

      expect(canUnloadUnitFromTransport(camp, 'transport-1', 'warrior-1', { q: 1, r: -1 })).toEqual({
        ok: false, reason: 'barbarian-camp', message: BLOCKING_MAP_ENTITY_MESSAGES['barbarian-camp'],
      });
      expect(canUnloadUnitFromTransport(enclave, 'transport-1', 'warrior-1', { q: 1, r: -1 })).toEqual({
        ok: false, reason: 'pirate-enclave', message: BLOCKING_MAP_ENTITY_MESSAGES['pirate-enclave'],
      });
      // Not an empty/placeholder string -- this is what actually reaches the toast.
      for (const reason of ['barbarian-camp', 'pirate-enclave', 'foreign-city'] as const) {
        expect(BLOCKING_MAP_ENTITY_MESSAGES[reason].length).toBeGreaterThan(10);
      }
    });

    // Hot-seat rule (#845, CLAUDE.md): gameplay legality keys off the acting
    // unit's owner, never state.currentPlayer. Whose seat is active must not
    // change whether a tile is a legal unload.
    it('gives the identical answer regardless of whose hot-seat turn is active', () => {
      const build = (currentPlayer: string) => readyLoadedState(s => {
        s.currentPlayer = currentPlayer;
        s.barbarianCamps = { 'camp-1': { id: 'camp-1', position: { q: 1, r: -1 }, strength: 10, spawnCooldown: 3 } as any };
      });
      const duringPlayer = build('player');
      const duringOther = build('ai-1');

      expect(getUnloadDestinations(duringOther, 'transport-1', 'warrior-1').map(hexKey))
        .toEqual(getUnloadDestinations(duringPlayer, 'transport-1', 'warrior-1').map(hexKey));
      expect(canUnloadUnitFromTransport(duringOther, 'transport-1', 'warrior-1', { q: 1, r: -1 }))
        .toEqual(canUnloadUnitFromTransport(duringPlayer, 'transport-1', 'warrior-1', { q: 1, r: -1 }));
    });
  });

  // #1000 — the dual reference (transport.cargoUnitIds ⇔ cargo.transportId) must
  // stay reciprocal across every real load/unload, and an *illegal* op must not
  // touch either side. Asserting `assertCargoReciprocity` after each real op is
  // the counterpart-drop guard: dropping either the manifest push/filter or the
  // transportId set/clear in the helper makes these throw.
  describe('#1000 both sides of the transport/cargo reference stay in lock-step', () => {
    it('a successful load writes BOTH the manifest and the back-pointer', () => {
      const result = loadUnitOntoTransport(state(), 'warrior-1', 'transport-1');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(fixtureValue(result.state.units['transport-1']).cargoUnitIds).toEqual(['warrior-1']);
      expect(fixtureValue(result.state.units['warrior-1']).transportId).toBe('transport-1');
      expect(fixtureValue(result.state.units['warrior-1']).position).toEqual(fixtureValue(result.state.units['transport-1']).position);
      assertCargoReciprocity(result.state);
    });

    it('a successful unload clears BOTH the manifest and the back-pointer', () => {
      const loaded = loadUnitOntoTransport(state(), 'warrior-1', 'transport-1');
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      const readyState = {
        ...loaded.state,
        units: {
          ...loaded.state.units,
          'warrior-1': { ...fixtureValue(loaded.state.units['warrior-1']), hasMoved: false, hasActed: false, movementPointsLeft: 2 },
        },
      };
      const result = unloadUnitFromTransport(readyState, 'transport-1', 'warrior-1', { q: 0, r: 1 });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(fixtureValue(result.state.units['transport-1']).cargoUnitIds).toEqual([]);
      expect(fixtureValue(result.state.units['warrior-1']).transportId).toBeUndefined();
      assertCargoReciprocity(result.state);
    });

    it('an illegal unload (non-adjacent destination) returns the input state untouched', () => {
      const loaded = loadUnitOntoTransport(state(), 'warrior-1', 'transport-1');
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      const readyState = {
        ...loaded.state,
        units: {
          ...loaded.state.units,
          'warrior-1': { ...fixtureValue(loaded.state.units['warrior-1']), hasMoved: false, hasActed: false, movementPointsLeft: 2 },
        },
      };
      const result = unloadUnitFromTransport(readyState, 'transport-1', 'warrior-1', { q: 3, r: 3 });
      expect(result.ok).toBe(false);
      // same object reference back — neither the manifest nor the back-pointer moved
      expect(result.state).toBe(readyState);
      expect(fixtureValue(result.state.units['transport-1']).cargoUnitIds).toEqual(['warrior-1']);
      expect(fixtureValue(result.state.units['warrior-1']).transportId).toBe('transport-1');
    });

    it('an illegal load (over capacity) returns the input state untouched', () => {
      const start = state();
      // transport cap is 2; put a size-2 cavalry aboard, then a warrior would overfill
      start.units['cavalry-1'] = { ...fixtureValue(start.units['warrior-1']), id: 'cavalry-1', type: 'cavalry', transportId: 'transport-1', position: { q: 1, r: 0 } };
      start.units['transport-1'] = { ...fixtureValue(start.units['transport-1']), cargoUnitIds: ['cavalry-1'] };
      owned(start.civilizations, 'player').units.push('cavalry-1');
      const result = loadUnitOntoTransport(start, 'warrior-1', 'transport-1');
      expect(result.ok).toBe(false);
      expect(result.state).toBe(start);
      expect(fixtureValue(result.state.units['transport-1']).cargoUnitIds).toEqual(['cavalry-1']);
      expect(fixtureValue(result.state.units['warrior-1']).transportId).toBeUndefined();
    });
  });

});

// #871: cargo is an armed land unit the instant it disembarks, so it obeys the same closed
// borders as the same unit walking there -- the (exempt) naval hull cannot smuggle it in.
describe('#871 cargo unload obeys closed borders', () => {
  function loadedNextToRival(mutate: (s: WorkingState) => void = () => {}): GameState {
    const loaded = loadUnitOntoTransport(state(), 'warrior-1', 'transport-1');
    if (!loaded.ok) throw new Error('setup: expected load to succeed');
    const ready = workingStateOf({
      ...loaded.state,
      units: {
        ...loaded.state.units,
        'warrior-1': { ...loaded.state.units['warrior-1']!, hasMoved: false, hasActed: false, movementPointsLeft: 2 },
      },
    });
    // (1,-1) becomes the rival's land; (0,1) stays the player's own shore.
    owned(ready, 'map').tiles['1,-1'] = draftOf(tile({ q: 1, r: -1 }, 'grassland', 'ai-1'));
    ready.civilizations['ai-1'] = {
      ...fixtureValue(ready.civilizations.player),
      id: 'ai-1', name: 'AI', isHuman: false, cities: [], units: [],
      diplomacy: createDiplomacyState(['player', 'ai-1'], 'ai-1'),
    };
    mutate(ready);
    return ready;
  }
  const treaty = (type: 'open_borders' | 'alliance', a: string, b: string) => ({ type, civA: a, civB: b, turnsRemaining: -1 });

  it('refuses a closed rival shore with the typed reason and never offers it', () => {
    const ready = loadedNextToRival();
    expect(getUnloadDestinations(ready, 'transport-1', 'warrior-1').map(hexKey)).not.toContain('1,-1');
    expect(canUnloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 1, r: -1 })).toMatchObject({
      ok: false, reason: 'closed-border',
    });
    const result = unloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 1, r: -1 });
    expect(result.ok).toBe(false);
    // Nothing moved, nothing corrupted: cargo is still aboard, reciprocally.
    expect(result.state.units['warrior-1']!.transportId).toBe('transport-1');
    assertCargoReciprocity(result.state);
  });

  it.each(['never granted', 'revoked'] as const)('cargo cannot borrow ship egress when access was %s', access => {
    let ready = loadedNextToRival(s => {
      // Coast is claimable by city territory; a naval hull may enter it without
      // an agreement, but its carried army has never occupied foreign land.
      fixtureValue(owned(s, 'map').tiles['1,0']).owner = 'ai-1';
    });
    expect(canClaimTile(ready.map.tiles['1,0'])).toBe(true);
    if (access === 'revoked') {
      const baseUnit = fixtureValue(ready.units['warrior-1']);
      ready = {
        ...ready,
        units: {
          ...ready.units,
          'player-settler': { ...baseUnit, id: 'player-settler', type: 'settler', owner: 'player', transportId: undefined, position: { q: 99, r: 99 } },
          'ai-settler': { ...baseUnit, id: 'ai-settler', type: 'settler', owner: 'ai-1', transportId: undefined, position: { q: 98, r: 99 } },
        },
        civilizations: {
          ...ready.civilizations,
          player: { ...fixtureValue(ready.civilizations.player), knownCivilizations: ['ai-1'], units: [...fixtureValue(ready.civilizations.player).units, 'player-settler'] },
          'ai-1': { ...fixtureValue(ready.civilizations['ai-1']), knownCivilizations: ['player'], units: [...fixtureValue(ready.civilizations['ai-1']).units, 'ai-settler'] },
        },
      };
      ready = commitTreatyAgreement(ready, 'player', 'ai-1', 'open_borders').state;
      expect(canUnloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 1, r: -1 }).ok).toBe(true);
      ready = { ...ready, civilizations: Object.fromEntries(Object.entries(ready.civilizations).map(([id, civ]) => [id, {
        ...civ, diplomacy: breakTreaty(civ.diplomacy, id === 'player' ? 'ai-1' : 'player', 'open_borders', ready.turn),
      }])) };
    }
    const before = structuredClone(ready);
    expect(getUnloadDestinations(ready, 'transport-1', 'warrior-1').map(hexKey)).not.toContain('1,-1');
    expect(canUnloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 1, r: -1 }))
      .toMatchObject({ ok: false, reason: 'closed-border' });
    const result = unloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 1, r: -1 });
    expect(result.ok).toBe(false);
    expect(result.state).toBe(ready);
    expect(ready).toEqual(before);
    assertCargoReciprocity(ready);
  });

  it('own shore is unaffected, so the unit is never stranded aboard', () => {
    const ready = loadedNextToRival();
    expect(getUnloadDestinations(ready, 'transport-1', 'warrior-1').map(hexKey)).toContain('0,1');
    expect(unloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 0, r: 1 }).ok).toBe(true);
  });

  it.each([
    ['open borders', (s: GameState) => {
      ownedDiplomacy(owned(s.civilizations, 'player')).treaties = [treaty('open_borders', 'player', 'ai-1')];
      ownedDiplomacy(owned(s.civilizations, 'ai-1')).treaties = [treaty('open_borders', 'ai-1', 'player')];
    }],
    ['alliance', (s: GameState) => {
      ownedDiplomacy(owned(s.civilizations, 'player')).treaties = [treaty('alliance', 'player', 'ai-1')];
      ownedDiplomacy(owned(s.civilizations, 'ai-1')).treaties = [treaty('alliance', 'ai-1', 'player')];
    }],
    ['war', (s: GameState) => {
      ownedDiplomacy(owned(s.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(s.civilizations, 'ai-1')).atWarWith = ['player'];
    }],
  ])('%s makes the same shore legal, preview and executor agreeing', (_name, grant) => {
    const ready = loadedNextToRival(grant);
    expect(getUnloadDestinations(ready, 'transport-1', 'warrior-1').map(hexKey)).toContain('1,-1');
    expect(canUnloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 1, r: -1 }).ok).toBe(true);
  });

  it('an exempt land unit (worker) may still disembark on the closed shore', () => {
    const loaded = loadUnitOntoTransport(state(), 'worker-1', 'transport-1');
    if (!loaded.ok) throw new Error('setup: expected load to succeed');
    const ready = workingStateOf({
      ...loaded.state,
      units: { ...loaded.state.units, 'worker-1': { ...loaded.state.units['worker-1']!, hasMoved: false, hasActed: false, movementPointsLeft: 2 } },
    });
    owned(ready, 'map').tiles['1,-1'] = draftOf(tile({ q: 1, r: -1 }, 'grassland', 'ai-1'));
    ready.civilizations['ai-1'] = {
      ...fixtureValue(ready.civilizations.player), id: 'ai-1', name: 'AI', isHuman: false, cities: [], units: [],
      diplomacy: createDiplomacyState(['player', 'ai-1'], 'ai-1'),
    };
    expect(canUnloadUnitFromTransport(ready, 'transport-1', 'worker-1', { q: 1, r: -1 }).ok).toBe(true);
  });

  it('rejects dead cargo, dead transport, and eliminated owner in getEmbarkedAssaultTarget', async () => {
    const loaded = loadUnitOntoTransport(state(), 'warrior-1', 'transport-1');
    if (!loaded.ok) throw new Error('setup: expected load to succeed');
    const ready = workingStateOf({
      ...loaded.state,
      units: {
        ...loaded.state.units,
        'warrior-1': { ...loaded.state.units['warrior-1']!, hasMoved: false, hasActed: false, movementPointsLeft: 2 },
        'enemy-1': unit({ id: 'enemy-1', owner: 'barbarian', position: { q: 1, r: -1 } }),
      },
    });
    expect(getEmbarkedAssaultTarget(ready, 'warrior-1', { q: 1, r: -1 }).ok).toBe(true);

    const deadCargo: GameState = {
      ...ready,
      units: { ...ready.units, 'warrior-1': { ...ready.units['warrior-1']!, health: 0 } },
    };
    expect(getEmbarkedAssaultTarget(deadCargo, 'warrior-1', { q: 1, r: -1 })).toEqual({ ok: false, reason: 'no-target' });

    const deadTransport: GameState = {
      ...ready,
      units: { ...ready.units, 'transport-1': { ...ready.units['transport-1']!, health: 0 } },
    };
    expect(getEmbarkedAssaultTarget(deadTransport, 'warrior-1', { q: 1, r: -1 })).toEqual({ ok: false, reason: 'no-target' });

    const elimOwner: GameState = {
      ...ready,
      civilizations: { ...ready.civilizations, player: { ...ready.civilizations.player!, isEliminated: true } },
    };
    expect(getEmbarkedAssaultTarget(elimOwner, 'warrior-1', { q: 1, r: -1 })).toEqual({ ok: false, reason: 'no-target' });

    const { detachCargoForEmbarkedAssault } = await import('@/domain/units/transport.commands');
    expect(detachCargoForEmbarkedAssault(deadCargo, 'warrior-1')).toEqual({ ok: false, state: deadCargo });
    expect(detachCargoForEmbarkedAssault(deadTransport, 'warrior-1')).toEqual({ ok: false, state: deadTransport });
    expect(detachCargoForEmbarkedAssault(elimOwner, 'warrior-1')).toEqual({ ok: false, state: elimOwner });

    const nanCargo: GameState = {
      ...ready,
      units: { ...ready.units, 'warrior-1': { ...ready.units['warrior-1']!, health: Number.NaN } },
    };
    expect(getEmbarkedAssaultTarget(nanCargo, 'warrior-1', { q: 1, r: -1 })).toEqual({ ok: false, reason: 'no-target' });
    expect(detachCargoForEmbarkedAssault(nanCargo, 'warrior-1')).toEqual({ ok: false, state: nanCargo });

    const infMpCargo: GameState = {
      ...ready,
      units: { ...ready.units, 'warrior-1': { ...ready.units['warrior-1']!, movementPointsLeft: Number.POSITIVE_INFINITY } },
    };
    expect(canUnloadUnitFromTransport(infMpCargo, 'transport-1', 'warrior-1', { q: 1, r: -1 }).ok).toBe(false);

    const baseLoad = state();
    expect(canLoadUnitOntoTransport({ ...baseLoad, units: { ...baseLoad.units, 'warrior-1': { ...baseLoad.units['warrior-1']!, health: 0 } } }, 'warrior-1', 'transport-1').ok).toBe(false);
    expect(canLoadUnitOntoTransport({ ...baseLoad, units: { ...baseLoad.units, 'warrior-1': { ...baseLoad.units['warrior-1']!, airBase: { kind: 'city', cityId: 'c1' } } } }, 'warrior-1', 'transport-1').ok).toBe(false);
    expect(canLoadUnitOntoTransport({ ...baseLoad, units: { ...baseLoad.units, 'warrior-1': { ...baseLoad.units['warrior-1']!, movementPointsLeft: Number.NaN } } }, 'warrior-1', 'transport-1').ok).toBe(false);
    expect(canLoadUnitOntoTransport({ ...baseLoad, units: { ...baseLoad.units, 'transport-1': { ...baseLoad.units['transport-1']!, health: Number.POSITIVE_INFINITY } } }, 'warrior-1', 'transport-1').ok).toBe(false);

    const unloaded = unloadUnitFromTransport(ready, 'transport-1', 'warrior-1', { q: 0, r: 1 });
    expect(unloaded.ok).toBe(true);
    expect(Number.isFinite(fixtureValue(unloaded.state.units['warrior-1']).movementPointsLeft)).toBe(true);
  });
});
