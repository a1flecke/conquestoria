import { describe, expect, it } from 'vitest';
import type { GameState, HexCoord, Unit } from '@/core/types';
import { workingStateOf } from '@/core/working-state';
import { groundFor, type AssaultTarget, type BattleContext } from '@/engine/ai/ai-assault';
import { beginCoordinatedTurn, type TurnUnderway } from '@/engine/ai/ai-coordinated-turn';
import { gatherConvoy, sailAndLand } from '@/engine/ai/ai-landing';
import { createOperationalRouting } from '@/engine/ai/ai-operational-routing';
import { createThreatMap } from '@/engine/ai/ai-threat-map';
import { EventBus } from '@/kernel/event-bus';
import { mapDistance } from '@/kernel/hex-utils';
import { getTransportCapacity } from '@/domain/units/transport.queries';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { fixtureValue } from '../../helpers/fixture-value';
import { assertCargoReciprocity } from '../../helpers/save-state-invariants';
import { at, embarked, piece, scene, surveyed, type Piece } from './puzzles/puzzle-harness';

const ME = 'ai-1';
const CITY: AssaultTarget = { id: 'overseas', position: at(13, 5) };
/** Home to the west, six columns of water, and the enemy's land to the east. */
const SEA = Object.fromEntries([5, 6, 7, 8, 9, 10].flatMap(q => Array.from({ length: 11 }, (_, r) => [`${q},${r}`, { terrain: 'coast' as const }])));

const mine = (id: string, type: Piece['type'], q: number, r: number, health?: number) => piece(id, type, ME, at(q, r), health);
const theirs = (id: string, type: Piece['type'], q: number, r: number) => piece(id, type, 'player', at(q, r));

/** The strait with everything in view but the tiles in `fog`. */
function strait(pieces: Piece[], aboard: string[] = [], fog: string[] = []): GameState {
  const state = scene({ width: 16, height: 11, tiles: SEA, player: { atWarWith: [ME] }, pieces });
  if (aboard.length > 0) embarked(state, 'ship', aboard);
  return surveyed(state, ME, fog);
}

function turnOf(state: GameState): TurnUnderway {
  const routing = createOperationalRouting();
  const contextFor = (current: GameState): BattleContext => ({ state: current, actorId: ME, routing, threats: createThreatMap(current, ME, routing) });
  const own = Object.values(state.units).filter(unit => unit.owner === ME);
  const afloat = (unit: Unit) => UNIT_DEFINITIONS[unit.type].domain === 'naval';
  const soldiers = own.filter(unit => !afloat(unit));
  const visible = state.civilizations[ME]?.visibility.tiles ?? {};
  const foes = Object.values(state.units).filter(unit => unit.owner === 'player' && !afloat(unit) && visible[`${unit.position.q},${unit.position.r}`] === 'visible');
  const turn = beginCoordinatedTurn(state, ME, new EventBus(), routing);
  sailAndLand(contextFor, turn, groundFor(contextFor(state), fixtureValue(soldiers[0]), foes), {
    ships: own.filter(unit => getTransportCapacity(unit) > 0), soldiers,
    warships: own.filter(unit => afloat(unit) && getTransportCapacity(unit) === 0),
  }, [CITY], foes);
  assertCargoReciprocity(turn.state);
  return turn;
}

/** The next turn, with every unit rested. */
const rested = (state: GameState): GameState => ({
  ...state, turn: state.turn + 1,
  units: Object.fromEntries(Object.entries(state.units).map(([id, unit]) =>
    [id, { ...unit, hasActed: false, movementPointsLeft: UNIT_DEFINITIONS[unit.type].movementPoints }])),
});
const where = (state: GameState, id: string): HexCoord => fixtureValue(state.units[id]).position;
const isAboard = (state: GameState, id: string): boolean => fixtureValue(state.units[id]).transportId !== undefined;

describe('a landing (#2308)', () => {
  it('meets, crosses and comes ashore together', () => {
    let state = strait([mine('ship', 'galleon', 6, 1), mine('a', 'swordsman', 4, 5), mine('b', 'swordsman', 2, 6)]);
    const landed: Record<string, number> = {};
    for (let turn = 1; turn <= 8 && Object.keys(landed).length < 2; turn += 1) {
      const before = state;
      state = turnOf(state).state;
      for (const id of ['a', 'b']) if (isAboard(before, id) && !isAboard(state, id)) landed[id] = turn;
      // Nobody crosses while the other is still at home.
      if (Object.keys(landed).length === 0 && where(state, 'ship').q > 8) expect([isAboard(state, 'a'), isAboard(state, 'b')]).toEqual([true, true]);
      state = rested(state);
    }
    expect(landed['a']).toBeDefined();
    expect(landed['b']).toBe(landed['a']);
    expect(mapDistance(state.map, where(state, 'a'), CITY.position)).toBeLessThanOrEqual(3);
  });

  it('does not set out against a defence it would not outlast', () => {
    const soldiers = [mine('ship', 'galleon', 5, 5), mine('a', 'swordsman', 4, 5), mine('b', 'swordsman', 4, 4)];
    expect(turnOf(strait(soldiers)).unitIds.size).toBeGreaterThan(0);
    const held = turnOf(strait([...soldiers, ...[at(13, 5), at(13, 4), at(12, 5), at(12, 6)].map((hex, index) => piece(`g${index}`, 'musketeer', 'player', hex))]));
    expect(held.unitIds.size).toBe(0);
    expect(held.steps).toEqual([]);
  });

  it('leaves the badly hurt at home', () => {
    const state = strait([mine('ship', 'galleon', 5, 5), mine('a', 'swordsman', 4, 5), mine('b', 'swordsman', 4, 4), mine('hurt', 'swordsman', 4, 6, 40)]);
    const turn = turnOf(state);
    expect(isAboard(turn.state, 'a') && isAboard(turn.state, 'b')).toBe(true);
    expect(turn.unitIds.has('hurt')).toBe(false);
  });

  it('waits off the beach when it cannot land this turn', () => {
    const state = strait([mine('ship', 'galleon', 5, 5), mine('a', 'swordsman', 4, 5), mine('b', 'swordsman', 4, 4)], ['a', 'b']);
    const ship = fixtureValue(state.units['ship']);
    // One movement point short of the shore.
    const slow: GameState = { ...state, units: { ...state.units, ship: { ...ship, position: at(6, 5), movementPointsLeft: 3 } } };
    for (const id of ['a', 'b']) (slow.units as Record<string, Unit>)[id] = { ...fixtureValue(slow.units[id]), position: at(6, 5) };
    const after = turnOf(slow).state;
    expect(isAboard(after, 'a') && isAboard(after, 'b')).toBe(true);
    expect(where(after, 'ship').q).toBeLessThan(9);
  });
});

describe('somebody out of sight in the way of a landing (#2308)', () => {
  const [ship, a, b] = [mine('ship', 'transport', 5, 5), mine('a', 'swordsman', 4, 5), mine('b', 'swordsman', 4, 4)];
  /** Where `id` ends its turn, and where it does once an enemy submarine lies there, or a warrior stands there in the fog. */
  const met = (type: 'submarine' | 'warrior', id: string, pieces: Piece[], aboard: string[]) => {
    const clear = where(turnOf(strait(pieces, aboard)).state, id);
    const fog = type === 'warrior' ? [`${clear.q},${clear.r}`] : [];
    const { state } = turnOf(strait([...pieces, theirs('lurker', type, clear.q, clear.r)], aboard, fog));
    return { clear, after: where(state, id), state };
  };

  it('turns the convoy to another tile on its way', () => {
    const { clear, after, state } = met('submarine', 'ship', [ship, a, b], ['a', 'b']);
    expect(after).not.toEqual(clear);
    expect(mapDistance(state.map, after, CITY.position)).toBeLessThan(mapDistance(state.map, ship.at, CITY.position));
  });

  it('keeps the warship with the transport all the same', () => {
    const pieces = [ship, a, b, mine('escort', 'frigate', 5, 8), theirs('raider', 'frigate', 9, 5)];
    const { clear, after, state } = met('submarine', 'ship', pieces, ['a', 'b']);
    expect(after).not.toEqual(clear);
    expect(after).not.toEqual(ship.at);
    expect(where(state, 'escort')).toEqual(after);
  });

  it('puts the soldiers ashore from another tile', () => {
    const near = { ...ship, at: at(8, 5) };
    const { clear, after, state } = met('submarine', 'ship', [near, a, b], ['a', 'b']);
    expect(after).not.toEqual(clear);
    expect([isAboard(state, 'a'), isAboard(state, 'b')]).toEqual([false, false]);
  });

  it('brings a soldier to the shore by another tile', () => {
    const far = mine('b', 'swordsman', 0, 6);
    const { clear, after, state } = met('warrior', 'b', [ship, a, far], []);
    expect(after).not.toEqual(clear);
    expect(mapDistance(state.map, after, ship.at)).toBeLessThan(mapDistance(state.map, far.at, ship.at));
  });
});

describe('a convoy and its escort (#2308, #1877)', () => {
  // Too far from the shore to land this turn, and an enemy frigate that can reach any tile on the way.
  const ship = mine('ship', 'transport', 5, 5);
  const soldiers = [mine('a', 'swordsman', 4, 5), mine('b', 'swordsman', 4, 4)];
  const escort = mine('escort', 'frigate', 5, 8);
  const raider = theirs('raider', 'frigate', 9, 5);
  const sailed = (pieces: Piece[], fog: string[] = []) => turnOf(strait([ship, ...soldiers, ...pieces], ['a', 'b'], fog));

  it('sends a warship ahead to the tile the transport stops on', () => {
    const { state, unitIds, steps } = sailed([escort, raider]);
    expect(where(state, 'escort')).toEqual(where(state, 'ship'));
    expect(unitIds.has('escort')).toBe(true);
    expect(steps.map(({ action }) => action.unitId)).toEqual(['escort', 'ship']);
    expect(where(state, 'ship').q).toBeGreaterThan(5);
  });

  it('keeps the warship with the transport for as long as anybody is aboard', () => {
    let state: GameState = strait([ship, ...soldiers, escort, raider], ['a', 'b']);
    for (let turn = 1; turn <= 4 && isAboard(state, 'a'); turn += 1) {
      state = turnOf(rested(state)).state;
      if (isAboard(state, 'a')) expect(where(state, 'escort')).toEqual(where(state, 'ship'));
    }
    expect([isAboard(state, 'a'), isAboard(state, 'b')]).toEqual([false, false]);
    expect(where(state, 'a').q).toBeGreaterThan(10);
  });

  it('covers two transports on one tile', () => {
    const second = [mine('ship2', 'transport', 5, 5), mine('c', 'swordsman', 4, 6)];
    const state = strait([ship, ...soldiers, escort, raider, ...second], ['a', 'b']);
    const { state: after } = turnOf(embarked(workingStateOf(state), 'ship2', ['c']));
    expect(where(after, 'ship')).toEqual(where(after, 'escort'));
    expect(where(after, 'ship2')).toEqual(where(after, 'escort'));
  });

  it('leaves the warship to its own work where nothing threatens the way', () => {
    const { state, unitIds } = sailed([escort]);
    expect(where(state, 'ship').q).toBeGreaterThan(5);
    expect(unitIds.has('escort')).toBe(false);
  });

  it('keeps out of a raider\'s reach with no warship to go along', () => {
    const { state } = sailed([raider]);
    expect(isAboard(state, 'a')).toBe(true);
    expect(mapDistance(state.map, where(state, 'ship'), raider.at)).toBeGreaterThan(mapDistance(state.map, at(5, 5), raider.at));
  });

  it('puts the soldiers ashore again when there is no such place', () => {
    const { state } = sailed([{ ...raider, at: at(7, 5) }]);
    expect([isAboard(state, 'a'), isAboard(state, 'b')]).toEqual([false, false]);
    expect(where(state, 'a').q).toBeLessThan(5);
    // The empty ship stays where it can fetch them, and does not sail on alone.
    expect(where(state, 'ship').q).toBeLessThanOrEqual(5);
  });

  it('boards nobody while the ship would be lost with them, and calls the warship nearer', () => {
    const far = mine('escort', 'frigate', 5, 0);
    const waiting = (pieces: Piece[]) => turnOf(strait([ship, ...soldiers, ...pieces]));
    const { state } = waiting([{ ...far, at: at(10, 0) }, raider]);
    expect([isAboard(state, 'a'), isAboard(state, 'b')]).toEqual([false, false]);
    expect(mapDistance(state.map, where(state, 'escort'), where(state, 'ship'))).toBeLessThan(mapDistance(state.map, at(10, 0), at(5, 5)));
    // With nothing to fear, or with the warship at hand, they go aboard.
    for (const pieces of [[], [escort, raider]]) expect(isAboard(waiting(pieces).state, 'a')).toBe(true);
  });

  it('knows nothing of a raider it cannot see', () => {
    const orders = (pieces: Piece[]) => sailed(pieces, ['9,5']).steps.map(({ action }) => action);
    expect(orders([escort, raider])).toEqual(orders([escort]));
  });
});

describe('who may cross (#2308)', () => {
  const home = { ai: { cities: [at(3, 5)] } };
  const convoyOf = (pieces: Piece[], { held = [], walking = [], aboard = [] }: { held?: string[]; walking?: string[]; aboard?: string[] } = {}) => {
    const state = scene({ width: 16, height: 11, tiles: SEA, player: { atWarWith: [ME] }, ...home, pieces });
    if (aboard.length > 0) embarked(state, 'ship', aboard);
    const { ships, soldiers, warships } = gatherConvoy(state, ME, new Set(held), new Set(walking));
    return { ships: ships.map(({ id }) => id), soldiers: soldiers.map(({ id }) => id).sort(), warships: warships.map(({ id }) => id) };
  };
  const all = [
    mine('ship', 'transport', 5, 5), mine('escort', 'frigate', 5, 8), mine('weak', 'warrior', 3, 5), mine('strong', 'swordsman', 3, 4),
    mine('far', 'archer', 1, 1), mine('settler', 'settler', 2, 5),
  ];

  it('takes the soldiers and leaves the weakest at a city to guard it', () => {
    expect(convoyOf(all)).toEqual({ ships: ['ship'], soldiers: ['far', 'strong'], warships: ['escort'] });
  });

  it('leaves nobody at a city where one who is held back already stands', () => {
    expect(convoyOf([...all, mine('guard', 'pikeman', 3, 5)], { held: ['guard'] }).soldiers).toEqual(['far', 'strong', 'weak']);
    // A guard that is somewhere else keeps no city.
    expect(convoyOf([...all, mine('guard', 'pikeman', 1, 1)], { held: ['guard'] }).soldiers).toEqual(['far', 'strong']);
  });

  it('leaves alone who is held back or has somebody to walk with', () => {
    expect(convoyOf(all, { held: ['ship', 'far'] })).toEqual({ ships: [], soldiers: ['strong'], warships: ['escort'] });
    expect(convoyOf(all, { walking: ['strong'] }).soldiers).toEqual(['far']);
  });

  it('counts the soldiers aboard, and does not take a ship that carries anybody else', () => {
    expect(convoyOf(all, { aboard: ['strong'] })).toMatchObject({ ships: ['ship'], soldiers: ['far', 'strong'] });
    expect(convoyOf(all, { aboard: ['settler'] })).toMatchObject({ ships: [], soldiers: ['far', 'strong'] });
  });
});
