import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { City, GameMap, GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { draftOf, type Draft } from '@/kernel/immutability';
import type { PirateFactionState } from '@/core/pirate-state';
import {
  applyBlockadeStreaks,
  applyPlannedRelocation,
  choosePirateIntent,
  derivePirateBlockades,
  derivePirateRaids,
  derivePirateSieges,
  getRelocationDirectionForViewer,
  choosePersistentPirateIntent,
  getPirateFleetLeader,
  shouldPirateFleetWithdraw,
  isTransportEscorted,
  planFlotillaRelocation,
} from '@/systems/pirate-behavior';
import { PIRATE_SIEGE_BLOCKADE_TURNS, PIRATE_SIEGE_DAMAGE, PIRATE_SIEGE_MIN_STAGE } from '@/systems/pirate-definitions';
import {
  deriveMajorCivBlockades,
  getBlockadedCityIds,
  getMajorCivBlockadeCityIds,
} from '@/domain/economy/blockade.queries';
import { simTimeout } from '../helpers/sim-timeout';
import { createMicroBoard } from '../helpers/micro-board';
import { owned, ownedAll, ownedDiplomacy, ownedOpponentAI, ownedPirates } from '../helpers/owned-state';

function mapWith(entries: Array<[number, number, GameMap['tiles'][string]['terrain']]>, width = 20): Draft<GameMap> {
  return {
    width,
    height: 20,
    wrapsHorizontally: false,
    rivers: [],
    tiles: Object.fromEntries(entries.map(([q, r, terrain]) => [`${q},${r}`, {
      coord: { q, r }, terrain, elevation: 'lowland', resource: null,
      improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    }])),
  };
}

function oceanGrid(min = 0, max = 14): Draft<GameMap> {
  const entries: Array<[number, number, 'ocean']> = [];
  for (let q = min; q <= max; q++) {
    for (let r = min; r <= max; r++) entries.push([q, r, 'ocean']);
  }
  return mapWith(entries, max + 1);
}

function stateWithMap(map: GameMap): WorkingState {
  const empty = { units: [], gold: 50 };
  const state = createMicroBoard({ seed: 'pirate-behavior', civs: { player: empty, 'ai-1': empty } });
  state.map = map;
  for (const civ of ownedAll(state.civilizations)) civ.visibility = { tiles: {}, lastSeen: {} };
  return state;
}

function unit(id: string, type: UnitType, owner: string, position: HexCoord): Draft<Unit> {
  return {
    id, type, owner, position, movementPointsLeft: 4, health: 100,
    experience: 0, hasMoved: false, hasActed: false, isResting: false,
    ...(type === 'transport' ? { cargoUnitIds: [] } : {}),
  };
}

function addUnit(state: WorkingState, value: Unit): void {
  state.units[value.id] = value;
  if (state.civilizations[value.owner]) owned(state.civilizations, value.owner).units.push(value.id);
}

function city(state: WorkingState, id: string, owner: string, position: HexCoord): City {
  const value: City = {
    id, owner, position, name: id, population: 2, food: 0, foodNeeded: 15,
    buildings: [], productionQueue: [], productionProgress: 0, ownedTiles: [position],
    workedTiles: [], focus: 'balanced', maturity: 'outpost',
    unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
  };
  state.cities[id] = value;
  owned(state.civilizations, owner).cities.push(id);
  return value;
}

function faction(
  id: `pirate-${number}`,
  behavior: PirateFactionState['behavior'],
  headquarters: Draft<PirateFactionState['headquarters']>,
  shipIds: string[],
  stage: PirateFactionState['maritimeStage'] = 3,
): Draft<PirateFactionState> {
  return {
    id, name: id, spawnedRound: 1, behavior, maritimeStage: stage,
    notoriety: behavior === 'blockading' ? 5 : behavior === 'raiding' ? 2 : 0,
    shipIds, headquarters, tributeByCiv: {}, demandByCiv: {}, contract: null,
    intent: null, transitionGuards: { emittedEventKeys: [] },
  };
}

describe('pirate escort and targeting', () => {
  it('retains a valid intent and replaces it after three rounds without progress', () => {
    const state = stateWithMap(oceanGrid());
    addUnit(state, unit('flagship', 'pirate_frigate', 'pirate-1', { q: 1, r: 1 }));
    addUnit(state, unit('old-target', 'transport', 'player', { q: 6, r: 6 }));
    addUnit(state, unit('new-target', 'transport', 'ai-1', { q: 4, r: 1 }));
    const current = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla',
      flagshipUnitId: 'flagship',
      relocation: { planned: null, lastRelocatedRound: null },
    }, ['flagship']);
    current.intent = {
      kind: 'raid',
      targetCivId: 'player',
      targetUnitId: 'old-target',
      plannedRound: 1,
      lastProgressRound: 3,
      lastTargetDistance: 10,
    };
    state.turn = 5;
    ownedPirates(state).factions[current.id] = current;

    expect(choosePersistentPirateIntent(state, current.id)).toMatchObject({
      targetUnitId: 'old-target',
    });

    state.turn = 6;
    expect(choosePersistentPirateIntent(state, current.id)).toMatchObject({
      targetUnitId: 'new-target',
    });
  });

  it('selects a stable leader and falls back to the strongest surviving hull', () => {
    const state = stateWithMap(oceanGrid());
    addUnit(state, unit('flagship', 'pirate_corsair', 'pirate-1', { q: 2, r: 2 }));
    addUnit(state, unit('strong-b', 'pirate_frigate', 'pirate-1', { q: 2, r: 3 }));
    addUnit(state, unit('strong-a', 'pirate_frigate', 'pirate-1', { q: 3, r: 2 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla',
      flagshipUnitId: 'flagship',
      relocation: { planned: null, lastRelocatedRound: null },
    }, ['flagship', 'strong-b', 'strong-a']);

    expect(getPirateFleetLeader(state, 'pirate-1')?.id).toBe('flagship');
    delete state.units.flagship;
    expect(getPirateFleetLeader(state, 'pirate-1')?.id).toBe('strong-a');
  });

  it('withdraws for challenge health or overwhelming visible local force', () => {
    const state = stateWithMap(oceanGrid());
    const flagship = unit('flagship', 'pirate_frigate', 'pirate-1', { q: 2, r: 2 });
    flagship.health = 30;
    addUnit(state, flagship);
    addUnit(state, unit('hostile', 'pirate_mothership', 'player', { q: 3, r: 2 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla',
      flagshipUnitId: 'flagship',
      relocation: { planned: null, lastRelocatedRound: null },
    }, ['flagship']);
    state.opponentChallenge = 'standard';

    expect(shouldPirateFleetWithdraw(state, 'pirate-1')).toBe(true);
    flagship.health = 100;
    expect(shouldPirateFleetWithdraw(state, 'pirate-1')).toBe(true);
  });

  it('lets a contract reduce the health threshold without attacking below 0.45x force', () => {
    const state = stateWithMap(oceanGrid());
    const flagship = unit('flagship', 'pirate_frigate', 'pirate-1', { q: 2, r: 2 });
    flagship.health = 35;
    addUnit(state, flagship);
    const current = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla',
      flagshipUnitId: 'flagship',
      relocation: { planned: null, lastRelocatedRound: null },
    }, ['flagship'], 5);
    ownedPirates(state).factions[current.id] = current;
    state.opponentChallenge = 'standard';
    expect(shouldPirateFleetWithdraw(state, current.id)).toBe(true);

    current.contract = {
      employerId: 'ai-1',
      targetId: 'player',
      startedRound: 1,
      expiresAfterRound: 20,
      successfulRaidCount: 0,
      exposed: false,
      exposureResolvedRaidKeys: [],
    };
    expect(shouldPirateFleetWithdraw(state, current.id)).toBe(false);

    addUnit(state, unit('hostile-a', 'pirate_mothership', 'player', { q: 3, r: 2 }));
    addUnit(state, unit('hostile-b', 'pirate_mothership', 'player', { q: 3, r: 3 }));
    addUnit(state, unit('hostile-c', 'pirate_mothership', 'player', { q: 2, r: 3 }));
    expect(shouldPirateFleetWithdraw(state, current.id)).toBe(true);
  });

  it('ignores targets outside the bounded naval search neighborhood', () => {
    const state = stateWithMap(oceanGrid(0, 60));
    addUnit(state, unit('pirate', 'pirate_frigate', 'pirate-1', { q: 1, r: 1 }));
    addUnit(state, unit('distant-transport', 'transport', 'player', { q: 50, r: 50 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'pirate',
      relocation: { planned: null, lastRelocatedRound: null },
    }, ['pirate']);

    expect(choosePirateIntent(state, 'pirate-1')).toBeNull();
  });

  // #1922: the search kept the nearest 24 units of any kind, so a land army or a screen of warships nearer than a prize
  // filled it and hid the prize.
  it('sees a prize behind more nearer units than the old cut of 24, land or sea', () => {
    const state = stateWithMap(oceanGrid(0, 14));
    addUnit(state, unit('pirate', 'pirate_frigate', 'pirate-1', { q: 1, r: 1 }));
    for (let index = 0; index < 25; index++) {
      const type = index % 2 === 0 ? 'warrior' : 'galley';
      addUnit(state, unit(`screen-${index}`, type, 'ai-1', { q: 1 + (index % 5), r: 2 + Math.floor(index / 5) }));
    }
    addUnit(state, unit('transport', 'transport', 'player', { q: 12, r: 1 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'pirate',
      relocation: { planned: null, lastRelocatedRound: null },
    }, ['pirate']);

    expect(choosePirateIntent(state, 'pirate-1')).toMatchObject({ kind: 'raid', targetUnitId: 'transport' });
  });

  it('requires a friendly warship or shore gun within two hexes as an escort (#2311)', () => {
    const state = stateWithMap(oceanGrid());
    const transport = unit('transport', 'transport', 'player', { q: 5, r: 5 });
    addUnit(state, transport);
    addUnit(state, unit('land', 'warrior', 'player', { q: 5, r: 4 }));
    addUnit(state, unit('civilian-ship', 'carrack', 'player', { q: 6, r: 5 }));
    addUnit(state, unit('far-warship', 'galley', 'player', { q: 8, r: 5 }));
    expect(isTransportEscorted(state, transport)).toBe(false);
    addUnit(state, unit('shore-archer', 'archer', 'player', { q: 7, r: 5 }));
    expect(isTransportEscorted(state, transport)).toBe(true);
    delete state.units['shore-archer'];

    addUnit(state, unit('escort', 'galley', 'player', { q: 5, r: 6 }));
    expect(isTransportEscorted(state, transport)).toBe(true);
    owned(state.units, 'escort').position = { ...transport.position };
    expect(isTransportEscorted(state, transport)).toBe(true);
  });

  it('does not turn an existing faction on a human who already carries the pressure cap (#1693)', () => {
    // Only a new faction's spawn asked the cap; an existing one could aim its raid at a human with two other
    // threats and become a third. With room under the cap the same transport is still the prize.
    const make = (atCap: boolean) => {
      const state = stateWithMap(oceanGrid());
      addUnit(state, unit('pirate', 'pirate_frigate', 'pirate-1', { q: 1, r: 1 }));
      addUnit(state, unit('transport', 'transport', 'player', { q: 3, r: 3 }));
      addUnit(state, unit('enemy-warship', 'galley', 'ai-1', { q: 4, r: 1 }));
      ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
        kind: 'coastal-enclave', position: { q: 0, r: 0 }, integrity: 100, maxIntegrity: 100,
      }, ['pirate']);
      state.barbarianCamps = {
        'camp-a': { id: 'camp-a', position: { q: 14, r: 14 }, strength: 5, spawnCooldown: 2 },
        'camp-b': { id: 'camp-b', position: { q: 13, r: 14 }, strength: 5, spawnCooldown: 2 },
      };
      ownedOpponentAI(state).pressureByCiv.player = {
        activeIndependentThreatIds: atCap ? ['barbarian:camp-a', 'barbarian:camp-b'] : ['barbarian:camp-a'],
        recoveryUntilTurn: 0, lastResolvedThreatTurn: null, lastWarningTurnByKey: {}, lastStrategicAudioTurn: null,
      };
      return state;
    };

    expect(choosePirateIntent(make(false), 'pirate-1')).toMatchObject({ targetCivId: 'player', targetUnitId: 'transport' });
    expect(choosePirateIntent(make(true), 'pirate-1')).toMatchObject({ targetCivId: 'ai-1', targetUnitId: 'enemy-warship' });
  });

  it('prioritizes unescorted transports, then coastal cities, hostile naval units, and Tier 3 escorted transports', () => {
    const state = stateWithMap(oceanGrid());
    addUnit(state, unit('pirate', 'pirate_frigate', 'pirate-1', { q: 1, r: 1 }));
    addUnit(state, unit('transport', 'transport', 'player', { q: 7, r: 7 }));
    addUnit(state, unit('enemy-warship', 'galley', 'ai-1', { q: 2, r: 1 }));
    addUnit(state, unit('independent-warship', 'galley', 'player', { q: 3, r: 2 }));
    city(state, 'port', 'ai-1', { q: 5, r: 5 });
    owned(state, 'map').tiles['5,5'] = { ...draftOf(fixtureValue(state.map.tiles['5,5'])), terrain: 'plains' };
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'coastal-enclave', position: { q: 0, r: 0 }, integrity: 100, maxIntegrity: 100,
    }, ['pirate']);

    expect(choosePirateIntent(state, 'pirate-1')).toMatchObject({ kind: 'raid', targetUnitId: 'transport' });
    addUnit(state, unit('escort', 'galley', 'player', { q: 7, r: 6 }));
    expect(choosePirateIntent(state, 'pirate-1')).toMatchObject({
      kind: 'raid', targetCityId: 'port', targetCivId: 'ai-1',
    });

    fixtureValue(ownedPirates(state).factions['pirate-1']).tributeByCiv['ai-1'] = { paidRound: 1, protectedUntilRound: 20 };
    expect(choosePirateIntent(state, 'pirate-1')).toMatchObject({ kind: 'raid', targetUnitId: 'independent-warship' });
    delete state.units['independent-warship'];
    expect(choosePirateIntent(state, 'pirate-1')).toBeNull();
    fixtureValue(ownedPirates(state).factions['pirate-1']).behavior = 'blockading';
    expect(choosePirateIntent(state, 'pirate-1')).toMatchObject({ kind: 'raid', targetUnitId: 'transport' });
  });

  // 2.1 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('raids every naval trade hull, not just cargo-capacity transports (#1503)', () => {
    // Victims used to be derived from `cargoCapacity !== undefined`, which is troop transports, so
    // the entire naval trader line was invisible. The hull roster is now the shared trade-role query.
    for (const type of ['naval_trader', 'steamship_trader', 'cargo_freighter', 'container_ship'] as UnitType[]) {
      const state = stateWithMap(oceanGrid());
      addUnit(state, unit('pirate', 'pirate_frigate', 'pirate-1', { q: 1, r: 1 }));
      addUnit(state, unit('hull', type, 'player', { q: 4, r: 1 }));
      ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
        kind: 'coastal-enclave', position: { q: 0, r: 0 }, integrity: 100, maxIntegrity: 100,
      }, ['pirate']);

      expect(choosePirateIntent(state, 'pirate-1'), `${type} is a prize`).toMatchObject({
        kind: 'raid', targetUnitId: 'hull',
      });
    }
  }, simTimeout(1_049));

  it('leaves an escorted merchant hull alone, then presses it when blockading (#1503)', () => {
    const state = stateWithMap(oceanGrid());
    addUnit(state, unit('pirate', 'pirate_frigate', 'pirate-1', { q: 1, r: 1 }));
    addUnit(state, unit('hull', 'steamship_trader', 'player', { q: 7, r: 7 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'coastal-enclave', position: { q: 0, r: 0 }, integrity: 100, maxIntegrity: 100,
    }, ['pirate']);

    expect(choosePirateIntent(state, 'pirate-1')).toMatchObject({ kind: 'raid', targetUnitId: 'hull' });
    // An escort makes the hull a defended prize: a raiding fleet has nothing else and disengages.
    addUnit(state, unit('escort', 'galley', 'player', { q: 7, r: 6 }));
    expect(choosePirateIntent(state, 'pirate-1')).toBeNull();
    // A blockading fleet presses through the escort to reach the prize.
    fixtureValue(ownedPirates(state).factions['pirate-1']).behavior = 'blockading';
    expect(choosePirateIntent(state, 'pirate-1')).toMatchObject({ kind: 'raid', targetUnitId: 'hull' });
    // Tribute protection still outweighs a blockading fleet.
    fixtureValue(ownedPirates(state).factions['pirate-1']).tributeByCiv['player'] = { paidRound: 1, protectedUntilRound: 20 };
    expect(choosePirateIntent(state, 'pirate-1')).toBeNull();
  });
});

describe('pirate raids and blockades', () => {
  it('derives at most one raid per faction and caps total plunder by stage and available treasury', () => {
    const state = stateWithMap(oceanGrid());
    owned(state.civilizations, 'player').gold = 7;
    city(state, 'port', 'player', { q: 5, r: 5 });
    owned(state, 'map').tiles['5,5'] = { ...draftOf(fixtureValue(state.map.tiles['5,5'])), terrain: 'plains' };
    addUnit(state, unit('p1', 'pirate_galley', 'pirate-1', { q: 5, r: 4 }));
    addUnit(state, unit('p2', 'pirate_corsair', 'pirate-2', { q: 6, r: 5 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, ['p1'], 1);
    ownedPirates(state).factions['pirate-2'] = faction('pirate-2', 'raiding', {
      kind: 'coastal-enclave', position: { q: 2, r: 2 }, integrity: 100, maxIntegrity: 100,
    }, ['p2'], 2);

    const raids = derivePirateRaids(state, {
      movements: [], attacks: [],
      transportKills: [{ factionId: 'pirate-1', victimCivId: 'player', unitId: 'lost-transport' }],
    });
    expect(raids.filter(raid => raid.factionId === 'pirate-1')).toHaveLength(1);
    expect(raids.map(raid => raid.amount)).toEqual([5, 2]);
    expect(raids.reduce((sum, raid) => sum + raid.amount, 0)).toBe(7);
  });

  it('does not report a successful economic raid when no gold can be plundered', () => {
    const state = stateWithMap(oceanGrid());
    owned(state.civilizations, 'player').gold = 0;
    city(state, 'port', 'player', { q: 5, r: 5 });
    owned(state, 'map').tiles['5,5'] = { ...draftOf(fixtureValue(state.map.tiles['5,5'])), terrain: 'plains' };
    addUnit(state, unit('pirate', 'pirate_galley', 'pirate-1', { q: 5, r: 4 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, ['pirate']);

    expect(derivePirateRaids(state, { movements: [], attacks: [], transportKills: [] })).toEqual([]);
  });

  // 2.0 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('uses every maritime-stage plunder cap and skips protected victims', () => {
    const expectedCaps = [5, 8, 12, 16, 20];
    for (const [index, expected] of expectedCaps.entries()) {
      const state = stateWithMap(oceanGrid());
      owned(state.civilizations, 'player').gold = 100;
      city(state, 'port', 'player', { q: 5, r: 5 });
      owned(state, 'map').tiles['5,5'] = { ...draftOf(fixtureValue(state.map.tiles['5,5'])), terrain: 'plains' };
      addUnit(state, unit('pirate', 'pirate_galley', 'pirate-1', { q: 5, r: 4 }));
      ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
        kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
      }, ['pirate'], (index + 1) as PirateFactionState['maritimeStage']);
      expect(fixtureValue(derivePirateRaids(state, { movements: [], attacks: [], transportKills: [] })[0]).amount).toBe(expected);
      fixtureValue(ownedPirates(state).factions['pirate-1']).tributeByCiv.player = { paidRound: 1, protectedUntilRound: 20 };
      expect(derivePirateRaids(state, { movements: [], attacks: [], transportKills: [] })).toEqual([]);
    }
  }, simTimeout(1_025));

  it('requires every blockade condition and removes protection or contract-invalid targets immediately', () => {
    const state = stateWithMap(oceanGrid());
    city(state, 'port', 'player', { q: 5, r: 5 });
    owned(state, 'map').tiles['5,5'] = { ...draftOf(fixtureValue(state.map.tiles['5,5'])), terrain: 'plains' };
    addUnit(state, unit('adjacent', 'pirate_corsair', 'pirate-1', { q: 5, r: 4 }));
    addUnit(state, unit('nearby', 'pirate_corsair', 'pirate-1', { q: 7, r: 4 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'blockading', {
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, ['adjacent', 'nearby']);

    expect(derivePirateBlockades(state)).toEqual([{ factionId: 'pirate-1', cityId: 'port', victimCivId: 'player' }]);
    owned(state.units, 'nearby').position = { q: 10, r: 10 };
    expect(derivePirateBlockades(state)).toEqual([]);
    owned(state.units, 'nearby').position = { q: 6, r: 4 };
    fixtureValue(ownedPirates(state).factions['pirate-1']).tributeByCiv.player = { paidRound: 1, protectedUntilRound: 20 };
    expect(derivePirateBlockades(state)).toEqual([]);
    delete fixtureValue(ownedPirates(state).factions['pirate-1']).tributeByCiv.player;
    fixtureValue(ownedPirates(state).factions['pirate-1']).maritimeStage = 5;
    fixtureValue(ownedPirates(state).factions['pirate-1']).contract = {
      employerId: 'ai-1', targetId: 'ai-1', startedRound: 1, expiresAfterRound: 20,
      successfulRaidCount: 0, exposed: false, exposureResolvedRaidKeys: [],
    };
    expect(derivePirateBlockades(state)).toEqual([]);
    fixtureValue(ownedPirates(state).factions['pirate-1']).contract = null;
    fixtureValue(ownedPirates(state).factions['pirate-1']).behavior = 'raiding';
    expect(derivePirateBlockades(state)).toEqual([]);
  });

  it('a besieging faction keeps producing the blockade its siege depends on', () => {
    const state = stateWithMap(oceanGrid());
    city(state, 'port', 'player', { q: 5, r: 5 });
    owned(state, 'map').tiles['5,5'] = { ...draftOf(fixtureValue(state.map.tiles['5,5'])), terrain: 'plains' };
    addUnit(state, unit('adjacent', 'pirate_frigate', 'pirate-1', { q: 5, r: 4 }));
    addUnit(state, unit('nearby', 'pirate_frigate', 'pirate-1', { q: 7, r: 4 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'besieging', {
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, ['adjacent', 'nearby']);

    expect(derivePirateBlockades(state)).toEqual([{ factionId: 'pirate-1', cityId: 'port', victimCivId: 'player' }]);
  });
});

describe('major-civ naval blockade (#1333)', () => {
  function coastalPort(state: WorkingState): void {
    city(state, 'port', 'player', { q: 5, r: 5 });
    owned(state, 'map').tiles['5,5'] = { ...draftOf(fixtureValue(state.map.tiles['5,5'])), terrain: 'plains' };
  }

  function atWar(state: GameState, a: string, b: string): void {
    ownedDiplomacy(owned(state.civilizations, a)).atWarWith = [b];
    ownedDiplomacy(owned(state.civilizations, b)).atWarWith = [a];
  }

  it('requires >=2 hostile warships within radius 2 and at least one adjacent', () => {
    const state = stateWithMap(oceanGrid());
    coastalPort(state);
    atWar(state, 'player', 'ai-1');
    addUnit(state, unit('s1', 'frigate', 'ai-1', { q: 4, r: 5 }));
    expect(deriveMajorCivBlockades(state)).toEqual([]);

    addUnit(state, unit('s2', 'frigate', 'ai-1', { q: 6, r: 5 }));
    expect(deriveMajorCivBlockades(state)).toEqual([
      { blockaderCivId: 'ai-1', cityId: 'port', victimCivId: 'player' },
    ]);

    // Two within radius but none adjacent: no blockade.
    owned(state.units, 's1').position = { q: 4, r: 4 };
    owned(state.units, 's2').position = { q: 6, r: 6 };
    expect(deriveMajorCivBlockades(state)).toEqual([]);
  });

  it('never blockades without war', () => {
    const state = stateWithMap(oceanGrid());
    coastalPort(state);
    addUnit(state, unit('s1', 'frigate', 'ai-1', { q: 4, r: 5 }));
    addUnit(state, unit('s2', 'frigate', 'ai-1', { q: 6, r: 5 }));
    expect(deriveMajorCivBlockades(state)).toEqual([]);
  });

  it('a defending combat naval unit in the ring breaks the blockade until it leaves', () => {
    const state = stateWithMap(oceanGrid());
    coastalPort(state);
    atWar(state, 'player', 'ai-1');
    addUnit(state, unit('s1', 'frigate', 'ai-1', { q: 4, r: 5 }));
    addUnit(state, unit('s2', 'frigate', 'ai-1', { q: 6, r: 5 }));
    addUnit(state, unit('d1', 'frigate', 'player', { q: 5, r: 4 }));
    expect(deriveMajorCivBlockades(state)).toEqual([]);

    owned(state.units, 'd1').position = { q: 12, r: 12 };
    expect(deriveMajorCivBlockades(state)).toEqual([
      { blockaderCivId: 'ai-1', cityId: 'port', victimCivId: 'player' },
    ]);
  });

  it('ignores transports, land units, and non-major-civ ships', () => {
    const state = stateWithMap(oceanGrid());
    coastalPort(state);
    atWar(state, 'player', 'ai-1');
    addUnit(state, unit('t1', 'transport', 'ai-1', { q: 4, r: 5 }));
    addUnit(state, unit('t2', 'transport', 'ai-1', { q: 6, r: 5 }));
    addUnit(state, unit('w1', 'warrior', 'ai-1', { q: 5, r: 4 }));
    addUnit(state, unit('p1', 'pirate_corsair', 'pirate', { q: 6, r: 5 }));
    expect(deriveMajorCivBlockades(state)).toEqual([]);
  });

  it('reports the city once when two hostile civs independently satisfy the conditions', () => {
    const state = stateWithMap(oceanGrid());
    coastalPort(state);
    const second = 'ai-2';
    state.civilizations[second] = {
      ...fixtureValue(state.civilizations['ai-1']),
      id: second,
      name: second,
      cities: [],
      units: [],
      diplomacy: { ...fixtureValue(state.civilizations['ai-1']).diplomacy, atWarWith: [] },
    };
    atWar(state, 'player', 'ai-1');
    atWar(state, 'player', second);
    addUnit(state, unit('s1', 'frigate', 'ai-1', { q: 4, r: 5 }));
    addUnit(state, unit('s2', 'frigate', 'ai-1', { q: 6, r: 5 }));
    addUnit(state, unit('s3', 'frigate', second, { q: 5, r: 4 }));
    addUnit(state, unit('s4', 'frigate', second, { q: 5, r: 6 }));

    expect(getMajorCivBlockadeCityIds(state)).toEqual(['port']);
    expect(deriveMajorCivBlockades(state)).toHaveLength(1);
  });

  it('unions pirate and major-civ blockades, deduped', () => {
    const state = stateWithMap(oceanGrid());
    coastalPort(state);
    atWar(state, 'player', 'ai-1');
    addUnit(state, unit('s1', 'frigate', 'ai-1', { q: 4, r: 5 }));
    addUnit(state, unit('s2', 'frigate', 'ai-1', { q: 6, r: 5 }));
    addUnit(state, unit('p1', 'pirate_corsair', 'pirate-1', { q: 5, r: 4 }));
    addUnit(state, unit('p2', 'pirate_corsair', 'pirate-1', { q: 5, r: 6 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'blockading', {
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, ['p1', 'p2']);

    expect(derivePirateBlockades(state)).toEqual([{ factionId: 'pirate-1', cityId: 'port', victimCivId: 'player' }]);
    expect(getBlockadedCityIds(state)).toEqual(['port']);
  });

  it('is viewer-independent: the derived set does not depend on currentPlayer', () => {
    const state = stateWithMap(oceanGrid());
    coastalPort(state);
    atWar(state, 'player', 'ai-1');
    addUnit(state, unit('s1', 'frigate', 'ai-1', { q: 4, r: 5 }));
    addUnit(state, unit('s2', 'frigate', 'ai-1', { q: 6, r: 5 }));
    state.currentPlayer = 'player';
    const asPlayer = getMajorCivBlockadeCityIds(state);
    state.currentPlayer = 'ai-1';
    expect(getMajorCivBlockadeCityIds(state)).toEqual(asPlayer);
  });
});

describe('applyBlockadeStreaks (#522)', () => {
  it('increments a faction\'s blockade streak for each currently-blockaded city', () => {
    const state = stateWithMap(oceanGrid());
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'besieging', {
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, []);

    const once = applyBlockadeStreaks(state, [{ factionId: 'pirate-1', cityId: 'city-a', victimCivId: 'player' }]);
    expect(once.pirates!.factions['pirate-1']!.blockadeStreakByCity?.['city-a']).toBe(1);

    const twice = applyBlockadeStreaks(once, [{ factionId: 'pirate-1', cityId: 'city-a', victimCivId: 'player' }]);
    expect(twice.pirates!.factions['pirate-1']!.blockadeStreakByCity?.['city-a']).toBe(2);
  });

  it('resets the streak for a city that is no longer in the active blockade set', () => {
    const state = stateWithMap(oceanGrid());
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'besieging', {
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, []);

    const once = applyBlockadeStreaks(state, [{ factionId: 'pirate-1', cityId: 'city-a', victimCivId: 'player' }]);
    const broken = applyBlockadeStreaks(once, []);

    expect(broken.pirates!.factions['pirate-1']!.blockadeStreakByCity?.['city-a']).toBeUndefined();
  });

  it('tracks streaks independently per city for the same faction', () => {
    const state = stateWithMap(oceanGrid());
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'besieging', {
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, []);

    const round1 = applyBlockadeStreaks(state, [
      { factionId: 'pirate-1', cityId: 'city-a', victimCivId: 'player' },
    ]);
    const round2 = applyBlockadeStreaks(round1, [
      { factionId: 'pirate-1', cityId: 'city-a', victimCivId: 'player' },
      { factionId: 'pirate-1', cityId: 'city-b', victimCivId: 'ai-1' },
    ]);

    expect(round2.pirates!.factions['pirate-1']!.blockadeStreakByCity).toEqual({ 'city-a': 2, 'city-b': 1 });
  });

  it('tolerates a faction with no blockadeStreakByCity field (old-save compatibility)', () => {
    const state = stateWithMap(oceanGrid());
    const legacyFaction = faction('pirate-1', 'besieging', {
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, []);
    delete (legacyFaction as { blockadeStreakByCity?: unknown }).blockadeStreakByCity;
    ownedPirates(state).factions['pirate-1'] = legacyFaction;

    const result = applyBlockadeStreaks(state, [{ factionId: 'pirate-1', cityId: 'city-a', victimCivId: 'player' }]);

    expect(result.pirates!.factions['pirate-1']!.blockadeStreakByCity).toEqual({ 'city-a': 1 });
  });

  it('is a no-op when there is no pirate state', () => {
    const state = stateWithMap(oceanGrid());
    state.pirates = undefined;

    expect(applyBlockadeStreaks(state, [])).toBe(state);
  });
});

describe('derivePirateSieges (#522)', () => {
  function blockadeReadyFaction(
    behavior: PirateFactionState['behavior'],
    stage: PirateFactionState['maritimeStage'],
    streak: number,
  ): Draft<PirateFactionState> {
    const f = faction('pirate-1', behavior, {
      kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100,
    }, [], stage);
    f.blockadeStreakByCity = { port: streak };
    return f;
  }

  const activeBlockade = [{ factionId: 'pirate-1' as const, cityId: 'port', victimCivId: 'player' }];

  it('produces a siege for a besieging faction on a city blockaded >= the threshold', () => {
    const state = stateWithMap(oceanGrid());
    ownedPirates(state).factions['pirate-1'] = blockadeReadyFaction('besieging', PIRATE_SIEGE_MIN_STAGE, PIRATE_SIEGE_BLOCKADE_TURNS);

    const sieges = derivePirateSieges(state, activeBlockade);

    expect(sieges).toHaveLength(1);
    expect(sieges[0]).toMatchObject({ factionId: 'pirate-1', cityId: 'port', victimCivId: 'player' });
    expect(fixtureValue(sieges[0]).rawDamage).toBe(PIRATE_SIEGE_DAMAGE[PIRATE_SIEGE_MIN_STAGE]);
  });

  it('produces no siege below the streak threshold (blockade-first warning window)', () => {
    const state = stateWithMap(oceanGrid());
    ownedPirates(state).factions['pirate-1'] = blockadeReadyFaction('besieging', PIRATE_SIEGE_MIN_STAGE, PIRATE_SIEGE_BLOCKADE_TURNS - 1);

    expect(derivePirateSieges(state, activeBlockade)).toHaveLength(0);
  });

  it('produces no siege for a merely blockading (not besieging) faction', () => {
    const state = stateWithMap(oceanGrid());
    ownedPirates(state).factions['pirate-1'] = blockadeReadyFaction('blockading', PIRATE_SIEGE_MIN_STAGE, PIRATE_SIEGE_BLOCKADE_TURNS);

    expect(derivePirateSieges(state, activeBlockade)).toHaveLength(0);
  });

  it('produces no siege below the siege stage floor', () => {
    const state = stateWithMap(oceanGrid());
    ownedPirates(state).factions['pirate-1'] = blockadeReadyFaction(
      'besieging', (PIRATE_SIEGE_MIN_STAGE - 1) as PirateFactionState['maritimeStage'], PIRATE_SIEGE_BLOCKADE_TURNS,
    );

    expect(derivePirateSieges(state, activeBlockade)).toHaveLength(0);
  });

  it('produces no siege for a city that is not in this round\'s active blockade set', () => {
    const state = stateWithMap(oceanGrid());
    ownedPirates(state).factions['pirate-1'] = blockadeReadyFaction('besieging', PIRATE_SIEGE_MIN_STAGE, PIRATE_SIEGE_BLOCKADE_TURNS);

    expect(derivePirateSieges(state, [])).toHaveLength(0);
  });

  it('produces no siege for an unknown faction id', () => {
    const state = stateWithMap(oceanGrid());

    expect(derivePirateSieges(state, activeBlockade)).toHaveLength(0);
  });
});

describe('flotilla relocation', () => {
  it('plans a contiguous two-to-four-hex ocean move and relocates the nearby formation atomically', () => {
    const state = stateWithMap(oceanGrid());
    state.turn = 4;
    addUnit(state, unit('flagship', 'pirate_frigate', 'pirate-1', { q: 6, r: 6 }));
    // #751: pirate_corsair is coastal-only; this fixture's map is an ocean grid, so the escort
    // needs an ocean-going hull instead (leadership here is flagship-based, not strength-based,
    // so hull choice doesn't affect who leads).
    addUnit(state, unit('escort', 'pirate_ironclad', 'pirate-1', { q: 6, r: 7 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'flagship', relocation: { planned: null, lastRelocatedRound: null },
    }, ['flagship', 'escort']);

    const plan = planFlotillaRelocation(state, 'pirate-1');
    expect(plan?.path.length).toBeGreaterThanOrEqual(2);
    expect(plan?.path.length).toBeLessThanOrEqual(4);
    expect(plan?.plannedRound).toBe(4);
    expect(plan?.resolvesOnRound).toBe(5);
    fixtureValue(ownedPirates(state).factions['pirate-1']).headquarters = {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'flagship',
      relocation: { planned: draftOf(plan), lastRelocatedRound: null },
    };
    const beforeOffset = {
      q: fixtureValue(state.units.escort).position.q - fixtureValue(state.units.flagship).position.q,
      r: fixtureValue(state.units.escort).position.r - fixtureValue(state.units.flagship).position.r,
    };
    const result = applyPlannedRelocation({ ...state, turn: 5 }, 'pirate-1');

    expect(result.facts.relocation).toMatchObject({ status: 'moved', factionId: 'pirate-1' });
    expect(fixtureValue(result.state.units.flagship).position).toEqual(plan!.path.at(-1));
    expect({
      q: fixtureValue(result.state.units.escort).position.q - fixtureValue(result.state.units.flagship).position.q,
      r: fixtureValue(result.state.units.escort).position.r - fixtureValue(result.state.units.flagship).position.r,
    }).toEqual(beforeOffset);
    expect(result.state.units.flagship).toMatchObject({ movementPointsLeft: 0, hasMoved: true, hasActed: true });
    expect(result.state.units.escort).toMatchObject({ movementPointsLeft: 0, hasMoved: true, hasActed: true });
  });

  it('moves toward the shipping it knows of (#2311)', () => {
    const state = stateWithMap(oceanGrid(0, 30));
    state.turn = 4;
    addUnit(state, unit('flagship', 'pirate_frigate', 'pirate-1', { q: 10, r: 10 }));
    addUnit(state, unit('trader', 'transport', 'player', { q: 20, r: 10 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'flagship', relocation: { planned: null, lastRelocatedRound: null },
    }, ['flagship']);

    const plan = fixtureValue(planFlotillaRelocation(state, 'pirate-1') ?? undefined);

    expect(plan.path.at(-1)).toEqual({ q: 14, r: 10 });
  });

  it('lets a ship that cannot follow stay behind instead of holding the flotilla (#2311)', () => {
    const state = stateWithMap(oceanGrid());
    state.turn = 5;
    addUnit(state, unit('flagship', 'pirate_frigate', 'pirate-1', { q: 6, r: 6 }));
    addUnit(state, unit('escort', 'pirate_ironclad', 'pirate-1', { q: 7, r: 6 }));
    addUnit(state, unit('stationary', 'pirate_galley', 'pirate-2', { q: 7, r: 5 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'flagship', relocation: {
        planned: { plannedRound: 4, resolvesOnRound: 5, direction: 'north', path: [{ q: 6, r: 5 }, { q: 6, r: 4 }] },
        lastRelocatedRound: null,
      },
    }, ['flagship', 'escort']);

    const result = applyPlannedRelocation(state, 'pirate-1');

    expect(result.facts.relocation.status).toBe('moved');
    expect(fixtureValue(result.state.units.flagship).position).toEqual({ q: 6, r: 4 });
    expect(fixtureValue(result.state.units.escort)).toMatchObject({ position: { q: 7, r: 6 }, movementPointsLeft: 4 });
    expect(result.facts.movements.map(movement => movement.unitId)).toEqual(['flagship']);
  });

  it('cancels relocation after a flagship attack, adjacent hostile warship, or failed formation placement', () => {
    const makeDue = () => {
      const state = stateWithMap(oceanGrid());
      state.turn = 5;
      addUnit(state, unit('flagship', 'pirate_frigate', 'pirate-1', { q: 6, r: 6 }));
      addUnit(state, unit('escort', 'pirate_corsair', 'pirate-1', { q: 6, r: 7 }));
      ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
        kind: 'deep-sea-flotilla', flagshipUnitId: 'flagship', relocation: {
          planned: { plannedRound: 4, resolvesOnRound: 5, direction: 'north', path: [{ q: 6, r: 5 }, { q: 6, r: 4 }] },
          lastRelocatedRound: null,
        },
      }, ['flagship', 'escort']);
      return state;
    };

    const attacked = makeDue();
    fixtureValue(ownedPirates(attacked).factions['pirate-1']).transitionGuards.lastFlagshipAttackedRound = 4;
    expect(applyPlannedRelocation(attacked, 'pirate-1').facts.relocation.status).toBe('cancelled');

    const threatened = makeDue();
    addUnit(threatened, unit('hostile', 'galley', 'player', { q: 5, r: 6 }));
    expect(applyPlannedRelocation(threatened, 'pirate-1').facts.relocation.status).toBe('cancelled');

    const blocked = makeDue();
    addUnit(blocked, unit('stationary', 'pirate_galley', 'pirate-2', { q: 6, r: 5 }));
    expect(applyPlannedRelocation(blocked, 'pirate-1').facts.relocation.status).toBe('cancelled');
  });

  it('reveals a relocation direction only through tracked viewer intel', () => {
    const state = stateWithMap(oceanGrid());
    ownedPirates(state).intelByCiv.player = {
      'pirate-1': {
        factionId: 'pirate-1', level: 'rumor', discoveredRound: 1, lastUpdatedRound: 1,
        approximateRegion: { center: { q: 5, r: 5 }, radius: 4 },
      },
    };
    expect(getRelocationDirectionForViewer(state, 'player', 'pirate-1')).toBeNull();
    fixtureValue(ownedPirates(state).intelByCiv.player)['pirate-1'] = {
      factionId: 'pirate-1', level: 'tracked', discoveredRound: 1, lastUpdatedRound: 4,
      lastKnownHeadquarters: { kind: 'deep-sea-flotilla', position: { q: 5, r: 5 }, observedRound: 4 },
      plannedRelocationDirection: 'south-east',
    };
    expect(getRelocationDirectionForViewer(state, 'player', 'pirate-1')).toBe('south-east');
    expect(getRelocationDirectionForViewer(state, 'ai-1', 'pirate-1')).toBeNull();
  });
});

describe('pirate sea-basin reachability (#2251)', () => {
  it('ignores closer prizes and coastal cities in a disconnected inland lake across a land isthmus', () => {
    const entries: Array<[number, number, GameMap['tiles'][string]['terrain']]> = [];
    for (let q = 0; q <= 10; q += 1) {
      for (let r = 0; r <= 6; r += 1) {
        // q === 4 is a continuous land isthmus splitting inland lake (q <= 3) from open ocean (q >= 5)
        const terrain = q === 4 ? 'grassland' : (q <= 3 ? 'coast' : 'ocean');
        entries.push([q, r, terrain]);
      }
    }
    entries.push([2, 2, 'grassland']); // inland-lake port city tile
    entries.push([10, 2, 'grassland']); // reachable outer-ocean port city tile
    const map = mapWith(entries, 12);
    // Overwrite the two city tiles with grassland
    fixtureValue(map.tiles['2,2']).terrain = 'grassland';
    fixtureValue(map.tiles['10,2']).terrain = 'grassland';

    const state = stateWithMap(map);
    addUnit(state, unit('flagship', 'pirate_frigate', 'pirate-1', { q: 5, r: 2 }));
    // Closer unescorted prize & richer city sit inside the disconnected inland lake (distance 2-3 across q=4 isthmus)
    addUnit(state, unit('lake-prize', 'transport', 'player', { q: 3, r: 2 }));
    city(state, 'lake-port', 'player', { q: 2, r: 2 });
    // Farther reachable prize & port sit in the pirate's own connected sea basin
    addUnit(state, unit('sea-prize', 'transport', 'ai-1', { q: 9, r: 2 }));
    city(state, 'sea-port', 'ai-1', { q: 10, r: 2 });

    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla',
      flagshipUnitId: 'flagship',
      relocation: { planned: null, lastRelocatedRound: null },
    }, ['flagship']);

    const raidIntent = choosePirateIntent(state, 'pirate-1');
    expect(raidIntent).toMatchObject({ kind: 'raid', targetUnitId: 'sea-prize' });

    delete state.units['sea-prize'];
    owned(state.civilizations, 'ai-1').units = [];
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'blockading', {
      kind: 'deep-sea-flotilla',
      flagshipUnitId: 'flagship',
      relocation: { planned: null, lastRelocatedRound: null },
    }, ['flagship']);

    const blockadeIntent = choosePirateIntent(state, 'pirate-1');
    expect(blockadeIntent).toMatchObject({ kind: 'blockade', targetCityId: 'sea-port' });
  });
});

describe('#2253 decoupled Pirate situation puzzles', () => {
  it('puzzle 7 (unescorted merchant raid vs escorted deterrence & tribute respect): raids an unescorted trader, disengages when escorted, and honors tribute even when blockading', () => {
    const state = stateWithMap(oceanGrid());
    addUnit(state, unit('flagship', 'pirate_frigate', 'pirate-1', { q: 2, r: 2 }));
    addUnit(state, unit('merchant', 'naval_trader', 'player', { q: 6, r: 2 }));
    const pirates = faction('pirate-1', 'raiding', {
      kind: 'coastal-enclave', position: { q: 1, r: 2 }, integrity: 100, maxIntegrity: 100,
    }, ['flagship']);
    ownedPirates(state).factions['pirate-1'] = pirates;

    expect(choosePirateIntent(state, 'pirate-1')).toMatchObject({ kind: 'raid', targetUnitId: 'merchant' });

    addUnit(state, unit('warship-escort', 'frigate', 'player', { q: 6, r: 3 }));
    expect(choosePirateIntent(state, 'pirate-1')).toBeNull();

    fixtureValue(ownedPirates(state).factions['pirate-1']).behavior = 'blockading';
    expect(choosePirateIntent(state, 'pirate-1')).toMatchObject({ kind: 'raid', targetUnitId: 'merchant' });

    fixtureValue(ownedPirates(state).factions['pirate-1']).tributeByCiv.player = {
      paidRound: state.turn,
      protectedUntilRound: state.turn + 5,
    };
    expect(choosePirateIntent(state, 'pirate-1')).toBeNull();
  });

  it('puzzle 8 (enclosed-lake target rejection): drops a persisted intent trapped in an enclosed inland lake and pivots to a reachable open-sea target', () => {
    const state = stateWithMap(oceanGrid(0, 12));
    // Carve a land ring around (4,4) so (4,4) is an enclosed inland lake unreachable from open sea (1,1).
    for (const [q, r] of [
      [3, 4], [3, 5], [4, 3], [4, 5], [5, 3], [5, 4],
    ] as const) {
      owned(state, 'map').tiles[`${q},${r}`] = {
        ...draftOf(fixtureValue(state.map.tiles[`${q},${r}`])),
        terrain: 'plains',
      };
    }
    addUnit(state, unit('flagship', 'pirate_frigate', 'pirate-1', { q: 1, r: 1 }));
    addUnit(state, unit('lake-barge', 'naval_trader', 'player', { q: 4, r: 4 }));
    addUnit(state, unit('sea-merchant', 'naval_trader', 'ai-1', { q: 1, r: 8 }));
    const pirates = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla',
      flagshipUnitId: 'flagship',
      relocation: { planned: null, lastRelocatedRound: null },
    }, ['flagship']);
    pirates.intent = {
      kind: 'raid',
      targetCivId: 'player',
      targetUnitId: 'lake-barge',
      plannedRound: 1,
      lastProgressRound: 1,
      lastTargetDistance: 6,
    };
    // Suppress player victim eligibility once sealed or verify persistent-intent path rejection drops lake-barge immediately.
    fixtureValue(pirates).tributeByCiv.player = { paidRound: 1, protectedUntilRound: 10 };
    state.turn = 2;
    ownedPirates(state).factions['pirate-1'] = pirates;

    const nextIntent = choosePersistentPirateIntent(state, 'pirate-1');
    expect(nextIntent).toMatchObject({
      kind: 'raid',
      targetCivId: 'ai-1',
      targetUnitId: 'sea-merchant',
    });
  });
});

describe('a fleet defends its haven only against ships it can reach (#2302)', () => {
  // A haven on an isthmus: the fleet sails the western sea, and the eastern water is a different one.
  const haven = (intruderAt: HexCoord) => {
    const map = oceanGrid();
    for (let r = 0; r <= 14; r++) fixtureValue(map.tiles[`6,${r}`]).terrain = 'plains';
    const state = stateWithMap(map);
    addUnit(state, unit('corsair', 'pirate_corsair', 'pirate-1', { q: 4, r: 7 }));
    addUnit(state, unit('intruder', 'galley', 'player', intruderAt));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'coastal-enclave', position: { q: 6, r: 7 }, integrity: 100, maxIntegrity: 100,
    }, ['corsair']);
    return state;
  };

  it('turns on a warship beside the haven in its own water', () => {
    expect(choosePersistentPirateIntent(haven({ q: 5, r: 7 }), 'pirate-1')?.targetUnitId).toBe('intruder');
  });

  it('ignores one in water it cannot sail to', () => {
    expect(choosePersistentPirateIntent(haven({ q: 7, r: 7 }), 'pirate-1')?.targetUnitId).not.toBe('intruder');
  });

  it('ignores dead warships as transport escorts and skips eliminated civs as raid targets', () => {
    const state = stateWithMap(oceanGrid());
    const transport = unit('t1', 'transport', 'player', { q: 5, r: 5 });
    const deadEscort = { ...unit('w1', 'frigate', 'player', { q: 5, r: 6 }), health: 0 };
    addUnit(state, transport);
    addUnit(state, deadEscort);
    expect(isTransportEscorted(state, transport)).toBe(false);

    addUnit(state, unit('corsair', 'pirate_corsair', 'pirate-1', { q: 2, r: 5 }));
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'coastal-enclave', position: { q: 1, r: 5 }, integrity: 100, maxIntegrity: 100,
    }, ['corsair']);
    owned(state.civilizations, 'player').isEliminated = true;
    expect(choosePirateIntent(state, 'pirate-1')?.targetCivId).not.toBe('player');

    state.units.w1 = { ...deadEscort, health: Number.POSITIVE_INFINITY };
    expect(isTransportEscorted(state, transport)).toBe(false);

    state.units.w1 = { ...deadEscort, health: 100 };
    expect(isTransportEscorted(state, transport)).toBe(false);
    owned(state.civilizations, 'player').isEliminated = false;
    expect(isTransportEscorted(state, { ...transport, health: 0 })).toBe(false);
  });

  it('sanitizes non-finite victim treasury and ignores dead pirate ships in derivePirateRaids', () => {
    const state = stateWithMap(oceanGrid());
    addUnit(state, { ...unit('dead-corsair', 'pirate_corsair', 'pirate-1', { q: 5, r: 4 }), health: 0 });
    addUnit(state, unit('trader', 'naval_trader', 'player', { q: 5, r: 5 }));
    owned(state.civilizations, 'player').gold = Number.NaN;
    ownedPirates(state).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'coastal-enclave', position: { q: 1, r: 5 }, integrity: 100, maxIntegrity: 100,
    }, ['dead-corsair']);
    expect(derivePirateRaids(state)).toEqual([]);

    const flotillaState = stateWithMap(oceanGrid());
    flotillaState.turn = 4;
    addUnit(flotillaState, { ...unit('dead-flagship', 'pirate_frigate', 'pirate-1', { q: 6, r: 6 }), health: 0 });
    ownedPirates(flotillaState).factions['pirate-1'] = faction('pirate-1', 'raiding', {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'dead-flagship', relocation: { planned: null, lastRelocatedRound: null },
    }, ['dead-flagship']);
    expect(planFlotillaRelocation(flotillaState, 'pirate-1')).toBeNull();
    owned(flotillaState.units, 'dead-flagship').health = 100;
    expect(planFlotillaRelocation({ ...flotillaState, turn: Number.NaN }, 'pirate-1')).toBeNull();

    ownedPirates(flotillaState).intelByCiv.player = {
      'pirate-1': { factionId: 'pirate-1', level: 'tracked', discoveredRound: 1, lastUpdatedRound: 4, plannedRelocationDirection: 'north' },
    };
    expect(getRelocationDirectionForViewer(flotillaState, 'player', 'pirate-1')).toBe('north');
    owned(flotillaState.civilizations, 'player').isEliminated = true;
    expect(getRelocationDirectionForViewer(flotillaState, 'player', 'pirate-1')).toBeNull();
  });
});
