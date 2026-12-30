import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import {
  chooseSaferAnchorage, getOwnHuntFoeUnitIds, isAIHostileOwner, isAIHostileUnit, isHullExposed,
} from '@/engine/ai/ai-hostility';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { EventBus } from '@/kernel/event-bus';
import type { GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { getUnitAttackProfile } from '@/domain/combat/attack-targeting.queries';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { refreshLastSeenPresentationsForCiv } from '@/domain/visibility/last-seen.commands';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { assertCargoReciprocity } from '../../helpers/save-state-invariants';
import { owned, ownedAll, ownedDiplomacy } from '../../helpers/owned-state';

describe('ai-hostility', () => {
  it('treats crisis forces as hostile when beast contests are disabled', () => {
    const state = createNewGame('rome', 'crisis-ai-hostility', 'small');
    owned(state, 'settings').aiContestsBeasts = false;

    expect(isAIHostileOwner(state, 'player', 'crisis-force')).toBe(true);
  });
});

// A hunt crisis aimed at a civ ends only when its foe is killed. With beast contests off the AI
// ignored every beast, so a beast hunt aimed at an AI civ could never end. The foe of the AI's own
// hunt is fair game; every other beast still is not.
describe('the foe of a civ\'s own hunt crisis', () => {
  function huntState() {
    const state = createNewGame('rome', 'hunt-foe-hostility', 'small');
    owned(state, 'settings').aiContestsBeasts = false;
    state.units['beast-hunt'] = {
      id: 'beast-hunt', type: 'beast_wolf', owner: 'beasts', position: { q: 0, r: 0 },
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    } as GameState['units'][string];
    state.units['beast-lair'] = { ...state.units['beast-hunt'], id: 'beast-lair' };
    state.activeCrises = {
      hunt: {
        id: 'hunt', flavorId: 'beast-awakening', archetype: 'hunt', targetCivId: 'player',
        cityIds: [], tileKeys: [], startedTurn: 1, stage: 'menacing', turnsInStage: 1, huntEntityId: 'beast-hunt',
      },
    };
    return state;
  }

  it('is hostile to the civ the hunt targets', () => {
    const state = huntState();
    expect(isAIHostileUnit(state, 'player', fixtureValue(state.units['beast-hunt']))).toBe(true);
    expect(getOwnHuntFoeUnitIds(state, 'player')).toEqual(new Set(['beast-hunt']));
  });

  it('leaves every other beast alone', () => {
    const state = huntState();
    expect(isAIHostileUnit(state, 'player', fixtureValue(state.units['beast-lair']))).toBe(false);
  });

  it('is not hostile to a civ the hunt does not target', () => {
    const state = huntState();
    owned(state.activeCrises, 'hunt').targetCivId = 'someone-else';
    expect(isAIHostileUnit(state, 'player', fixtureValue(state.units['beast-hunt']))).toBe(false);
  });

  it('names the pirate ship of a pirate hunt', () => {
    const state = huntState();
    state.activeCrises!.hunt = { ...fixtureValue(state.activeCrises!.hunt), flavorId: 'corsair-armada', huntEntityId: 'fleet-1' };
    state.pirateFleets = { 'fleet-1': { unitId: 'ship-1' } } as unknown as GameState['pirateFleets'];
    expect(getOwnHuntFoeUnitIds(state, 'player')).toEqual(new Set(['ship-1']));
  });

  it('treats a beast trespassing on the civ\'s own land as hostile even when aiContestsBeasts is off (#2333 F11)', () => {
    const state = huntState();
    const lairBeast = fixtureValue(state.units['beast-lair']);
    const tile = fixtureValue(owned(state, 'map').tiles[hexKey(lairBeast.position)]);
    tile.owner = null;
    expect(isAIHostileUnit(state, 'player', lairBeast)).toBe(false);

    tile.owner = 'player';
    expect(isAIHostileUnit(state, 'player', lairBeast)).toBe(true);
  });
});

/**
 * #1877: a transport no plan holds was left wherever it last stopped. A pirate mothership hit one three rounds
 * running (47, 41, 26 damage) and sank it, and the invasion that later needed it had no hull. A transport nobody
 * holds that a visible hostile can reach and attack next turn now withdraws out of that reach. Ships cannot enter
 * a city, so a port is no refuge; among safe tiles it keeps nearest its own ports.
 *
 * Geometry (small non-wrapped map, all coast): the AI's port city at (0,0), the transport out at (3,0), and the
 * pirate frigate east of it on the same row, exactly at the edge of its next-turn reach.
 */
const AI = 'ai-1';
const PIRATE = 'pirate-1';
const PORT = { q: 0, r: 0 };
const WAITING = { q: 3, r: 0 };

/** The farthest a hostile can strike next turn: its full move, then its attack range. */
const nextTurnReach = (type: UnitType) => UNIT_DEFINITIONS[type].movementPoints + getUnitAttackProfile(type).range;
const PIRATE_AT = { q: WAITING.q + nextTurnReach('pirate_frigate'), r: 0 };

function addUnit(state: WorkingState, id: string, type: UnitType, owner: string, position: HexCoord, o: Partial<Unit> = {}): Unit {
  const unit = { ...createUnit(type, owner, position, state.idCounters), id, ...o };
  state.units[id] = unit;
  if (state.civilizations[owner]) owned(state.civilizations, owner).units.push(id);
  return unit;
}

function harbor(options: { port?: boolean; pirate?: boolean; pirateVisible?: boolean } = {}): WorkingState {
  const state = createNewGame({
    civType: 'egypt', mapSize: 'small', opponentCount: 1,
    gameTitle: 'Harbor', seed: 'naval-safety', opponentChallenge: 'standard',
  });
  state.turn = 30;
  state.units = {};
  state.cities = {};
  state.barbarianCamps = {};
  owned(state, 'map').wrapsHorizontally = false;
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    tile.terrain = 'coast';
    tile.elevation = 'lowland';
    tile.owner = null;
    tile.resource = null;
    tile.improvement = 'none';
    tile.improvementTurnsLeft = 0;
  }
  for (const civ of ownedAll(state.civilizations)) { civ.units = []; civ.cities = []; }
  const civ = owned(state.civilizations, AI);
  // The AI's home: a port city, or (without one) inland land far up the map, so it stays alive either way.
  const home = options.port === false ? { q: 0, r: 8 } : PORT;
  owned(state, 'map').tiles[hexKey(home)]!.terrain = 'grassland';
  if (options.port === false) {
    for (const key of ['0,7', '1,7', '-1,8', '1,8', '0,9', '-1,9']) {
      if (state.map.tiles[key]) owned(state, 'map').tiles[key]!.terrain = 'grassland';
    }
  }
  const city = foundCity(AI, home, state.map, state.idCounters);
  state.cities[city.id] = city;
  civ.cities = [city.id];
  owned(state, 'map').tiles[hexKey(home)]!.owner = AI;
  addUnit(state, 'ship', 'transport', AI, WAITING);
  if (options.pirate !== false) addUnit(state, 'pirate-ship', 'pirate_frigate', PIRATE, PIRATE_AT);
  owned(civ, 'visibility').tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, 'visible' as const]));
  if (options.pirateVisible === false) owned(civ, 'visibility').tiles[hexKey(PIRATE_AT)] = 'fog';
  return workingStateOf(refreshLastSeenPresentationsForCiv(state, AI));
}

describe('#1877 a transport no plan holds does not wait in reach of a known pirate', () => {
  it('does not withdraw onto a visible foreign ship', () => {
    const state = harbor();
    const ship = state.units.ship!;
    const first = chooseSaferAnchorage(state, AI, ship)!;
    expect(first).not.toBeNull();
    addUnit(state, 'other', 'transport', 'player', first);
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [AI];
    expect(chooseSaferAnchorage(state, AI, ship)).not.toEqual(first);
  });

  it('is exposed where it waits, and withdraws out of reach toward home waters', () => {
    const state = harbor();
    const ship = state.units.ship!;
    // The prerequisite of the loss: the frigate can sail in and fire on the hull next turn.
    expect(isHullExposed(state, AI, ship, WAITING)).toBe(true);
    const anchorage = chooseSaferAnchorage(state, AI, ship)!;
    expect(anchorage).not.toBeNull();
    expect(isHullExposed(state, AI, ship, anchorage)).toBe(false);

    const after = processNonHumanMajorRound(state, new EventBus()).state;

    const moved = after.units.ship!;
    expect(moved.position).toEqual(anchorage);
    expect(isHullExposed(after, AI, moved, moved.position)).toBe(false);
    // It withdraws toward its port, not out to sea.
    expect(hexDistance(moved.position, PORT)).toBeLessThan(hexDistance(WAITING, PORT));
    assertCargoReciprocity(after);
  });

  it('takes its cargo with it', () => {
    const state = harbor();
    addUnit(state, 'passenger', 'warrior', AI, WAITING, { transportId: 'ship' });
    state.units.ship = { ...state.units.ship!, cargoUnitIds: ['passenger'] };

    const after = processNonHumanMajorRound(state, new EventBus()).state;

    expect(after.units.ship!.position).not.toEqual(WAITING);
    expect(after.units.passenger!.transportId).toBe('ship');
    expect(after.units.passenger!.position).toEqual(after.units.ship!.position);
    assertCargoReciprocity(after);
  });

  it('stays put in safe water', () => {
    const state = harbor({ pirate: false });
    expect(isHullExposed(state, AI, state.units.ship!, WAITING)).toBe(false);
    expect(processNonHumanMajorRound(state, new EventBus()).state.units.ship!.position).toEqual(WAITING);
  });

  it('does not react to a pirate it cannot see', () => {
    const state = harbor({ pirateVisible: false });
    expect(isHullExposed(state, AI, state.units.ship!, WAITING)).toBe(false);
    expect(processNonHumanMajorRound(state, new EventBus()).state.units.ship!.position).toEqual(WAITING);
  });

  it('ignores a pirate just beyond its next-turn reach', () => {
    const state = harbor();
    const beyond = { q: PIRATE_AT.q + 1, r: 0 };
    state.units['pirate-ship'] = { ...state.units['pirate-ship']!, position: beyond };
    expect(isHullExposed(state, AI, state.units.ship!, WAITING)).toBe(false);
    expect(processNonHumanMajorRound(state, new EventBus()).state.units.ship!.position).toEqual(WAITING);
  });

  it('ignores a pirate fleet it pays tribute to', () => {
    const state = harbor();
    state.pirates = {
      ...state.pirates!,
      factions: {
        [PIRATE]: {
          id: PIRATE, name: 'The Red Wake', spawnedRound: 1, behavior: 'raiding',
          maritimeStage: 3, notoriety: 5, shipIds: ['pirate-ship'],
          headquarters: { kind: 'coastal-enclave', position: PIRATE_AT, integrity: 100, maxIntegrity: 100 },
          tributeByCiv: { [AI]: { paidRound: state.turn, protectedUntilRound: state.turn + 5 } },
          demandByCiv: {}, contract: null, intent: null, transitionGuards: { emittedEventKeys: [] },
        },
      },
    };
    expect(isHullExposed(state, AI, state.units.ship!, WAITING)).toBe(false);
    expect(processNonHumanMajorRound(state, new EventBus()).state.units.ship!.position).toEqual(WAITING);
  });

  it('still withdraws when it has no port', () => {
    const state = harbor({ port: false });
    expect(isHullExposed(state, AI, state.units.ship!, WAITING)).toBe(true);
    const after = processNonHumanMajorRound(state, new EventBus()).state;
    expect(after.units.ship!.position).not.toEqual(WAITING);
    expect(isHullExposed(after, AI, after.units.ship!, after.units.ship!.position)).toBe(false);
  });

  it('holds when every reachable tile is still in reach', () => {
    const state = harbor();
    const beside = { q: WAITING.q + 1, r: 0 };
    state.units['pirate-ship'] = { ...state.units['pirate-ship']!, position: beside };
    expect(isHullExposed(state, AI, state.units.ship!, WAITING)).toBe(true);
    expect(chooseSaferAnchorage(state, AI, state.units.ship!)).toBeNull();
    expect(processNonHumanMajorRound(state, new EventBus()).state.units.ship!.position).toEqual(WAITING);
  });

  it('ignores a dead pirate ship when checking hull exposure', () => {
    const state = harbor();
    state.units['pirate-ship'] = { ...state.units['pirate-ship']!, health: 0 };
    expect(isHullExposed(state, AI, state.units.ship!, WAITING)).toBe(false);
  });
});
