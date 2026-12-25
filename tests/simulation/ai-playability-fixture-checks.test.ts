import { owned } from '../helpers/owned-state';
import { describe, expect, it } from 'vitest';
import type { GameState, UnitType } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnit } from '@/systems/unit-lifecycle';
import { assertMissionAircraftBased, assertPlainSaveData, clearPlayOnVictory, isWriteToFrozenState, withLivingHotSeat, withLivingObserverSeat } from './ai-playability-fixture';

/**
 * #1934: the campaign fixture checks each round's input with one walk instead of three whole-state `JSON.stringify`
 * calls. The walk must still reject anything a save cannot hold, and a frozen input must turn every kind of write
 * into an error the fixture reports as "input mutated".
 */

function asState(value: unknown): GameState {
  return value as GameState;
}

function thrown(write: () => void): unknown {
  try {
    write();
  } catch (error) {
    return error;
  }
  throw new Error('the write did not throw');
}

describe('campaign fixture state checks (#1934)', () => {
  it('accepts plain save data, shared subtrees included', () => {
    const shared = { hp: 10 };
    expect(() => assertPlainSaveData(asState({ a: shared, b: [shared, 'x', true, null, undefined] }), 's', false))
      .not.toThrow();
  });

  it.each([
    ['a non-finite number', { a: { b: Number.NaN } }, 'non-finite number at state.a.b'],
    ['an infinity in an array', { a: [1, Infinity] }, 'non-finite number at state.a.1'],
    ['a Map', { a: new Map([['k', 1]]) }, 'state.a is not a plain object or array'],
    ['a Date', { a: new Date(0) }, 'state.a is not a plain object or array'],
    ['a function', { a: () => 1 }, 'function at state.a is not save data'],
    ['a bigint', { a: 1n }, 'bigint at state.a is not save data'],
  ])('rejects %s', (_name, value, message) => {
    expect(() => assertPlainSaveData(asState(value), 's', false)).toThrow(`s: ${message}`);
  });

  it('rejects a cycle', () => {
    const value: Record<string, unknown> = { a: {} };
    (value.a as Record<string, unknown>).back = value;
    expect(() => assertPlainSaveData(asState(value), 's', false)).toThrow('s: cycle at state.a.back');
  });

  it('freezes every object, so each kind of write to the input throws and is classified as one', () => {
    const state = asState({ units: { u1: { hp: 10, path: [1, 2] } }, list: [3, 1, 2] });
    assertPlainSaveData(state, 's', true);
    const raw = state as unknown as { units: Record<string, { hp: number; path: number[] }>; list: number[] };
    const writes = [
      () => { raw.units.u1!.hp = 9; },
      () => { raw.units.u2 = { hp: 1, path: [] }; },
      () => { delete raw.units.u1; },
      () => { raw.units.u1!.path.push(3); },
      () => { raw.list.sort(); },
      () => { Object.defineProperty(raw.units, 'u1', { value: 1 }); },
    ];
    for (const write of writes) expect(isWriteToFrozenState(thrown(write))).toBe(true);
    expect(raw.units.u1).toEqual({ hp: 10, path: [1, 2] });
  });

  it('does not freeze when asked only to check', () => {
    const state = asState({ a: { b: 1 } });
    assertPlainSaveData(state, 's', false);
    expect(Object.isFrozen((state as unknown as { a: object }).a)).toBe(false);
  });

  it('does not classify an ordinary failure as a write to the input', () => {
    expect(isWriteToFrozenState(new TypeError('Cannot read properties of undefined'))).toBe(false);
    expect(isWriteToFrozenState(new Error('Cannot assign to read only property'))).toBe(false);
  });
});

describe('the observer seat of an all-AI campaign (#1934)', () => {
  function seats(civs: Record<string, { isHuman: boolean; isEliminated?: boolean }>, currentPlayer: string): GameState {
    return asState({ currentPlayer, civilizations: Object.fromEntries(Object.entries(civs).map(([id, civ]) => [id, { id, ...civ }])) });
  }

  it('moves the chair off a conquered civ to the first living one', () => {
    const state = seats({ player: { isHuman: false, isEliminated: true }, 'ai-2': { isHuman: false }, 'ai-1': { isHuman: false } }, 'player');
    expect(withLivingObserverSeat(state).currentPlayer).toBe('ai-1');
  });

  it('leaves a living chair alone', () => {
    const state = seats({ player: { isHuman: false }, 'ai-1': { isHuman: false, isEliminated: true } }, 'player');
    expect(withLivingObserverSeat(state)).toBe(state);
  });

  it('leaves a game with a human seat alone, so the real elimination rules stay under test', () => {
    const state = seats({ player: { isHuman: true, isEliminated: true }, 'ai-1': { isHuman: false } }, 'player');
    expect(withLivingObserverSeat(state)).toBe(state);
  });
});

describe('a fallen hot-seat chair (#1934)', () => {
  // Two human seats and an AI; the AIs now conquer a human seat, which the real turn flow skips
  // (resolveHotSeatPostSimulation). Liveness reads cities, so a living seat owns one.
  function hotSeat(eliminated: string[], currentPlayer: string): GameState {
    const ids = ['player-1', 'player-2', 'ai-1'];
    return asState({
      turn: 90,
      currentPlayer,
      gameOver: false,
      winner: null,
      hotSeat: { playerCount: 2, players: ids.map(slotId => ({ slotId, isHuman: slotId.startsWith('player'), name: slotId, civType: 'egypt' })) },
      civilizations: Object.fromEntries(ids.map(id => [id, { id, isHuman: id.startsWith('player'), isEliminated: eliminated.includes(id) }])),
      cities: Object.fromEntries(ids.filter(id => !eliminated.includes(id)).map(id => ['c-' + id, { id: 'c-' + id, owner: id }])),
      units: {},
    });
  }

  it('hands the turn to the next living human seat', () => {
    expect(withLivingHotSeat(hotSeat(['player-1'], 'player-1')).currentPlayer).toBe('player-2');
  });

  it('ends the game when no human seat is left', () => {
    const result = withLivingHotSeat(hotSeat(['player-1', 'player-2'], 'player-1'));
    expect(result).toMatchObject({ gameOver: true, winner: null, gameOverReason: 'all-humans-eliminated' });
  });

  it('leaves a living chair alone', () => {
    const state = hotSeat(['player-2'], 'player-1');
    expect(withLivingHotSeat(state)).toBe(state);
  });

  it('leaves a solo game alone, so solo defeat stays with the world turn', () => {
    const state = asState({ currentPlayer: 'player', civilizations: { player: { id: 'player', isHuman: true, isEliminated: true } } });
    expect(withLivingHotSeat(state)).toBe(state);
  });
});

describe('playing on after a victory (#1934)', () => {
  function ended(fields: Record<string, unknown>): GameState {
    return asState({ turn: 120, currentPlayer: 'player', ...fields });
  }

  it('clears a Legacy win that leaves rivals standing and reports it', () => {
    const result = clearPlayOnVictory(
      ended({ gameOver: true, winner: 'ai-2', winners: ['ai-2', 'ai-3'], gameOverReason: 'cultural' }), 116);
    expect(result.victory).toEqual({ round: 116, winner: 'ai-2', gameOverReason: 'cultural' });
    expect(result.state).toEqual({ turn: 120, currentPlayer: 'player', gameOver: false, winner: null });
  });

  it('keeps domination and solo defeat final, so they still end the campaign', () => {
    for (const gameOverReason of ['domination', 'all-humans-eliminated']) {
      const state = ended({ gameOver: true, winner: 'ai-1', gameOverReason });
      expect(clearPlayOnVictory(state, 50)).toEqual({ state, victory: null });
    }
  });

  it('leaves a game in progress alone', () => {
    const state = ended({ gameOver: false, winner: null });
    expect(clearPlayOnVictory(state, 10)).toEqual({ state, victory: null });
  });
});

// #1934: a fighter with no base can neither strike nor rebase, so the late-era fixture's loose fighters sat out every
// war while idle-unit exploration walked them to the map's edge. The game bases every aircraft it makes.
describe('aircraft in a simulated campaign (#1934)', () => {
  function withAircraft(type: UnitType, airBase?: GameState['units'][string]['airBase']): GameState {
    const state = createNewGame(undefined, 'fixture-air-check', 'small');
    const anchor = Object.values(state.units).find(unit => unit.owner === state.currentPlayer)!;
    const aircraft = { ...createUnit(type, anchor.owner, anchor.position, state.idCounters), id: 'loose-air', airBase };
    state.units[aircraft.id] = aircraft;
    owned(state.civilizations, anchor.owner).units.push(aircraft.id);
    return state;
  }

  it('rejects a mission aircraft with no base', () => {
    expect(() => assertMissionAircraftBased(withAircraft('wwii_fighter'), 'seed-x'))
      .toThrow(/seed-x: aircraft loose-air \(wwii_fighter\) has no air base/);
  });

  it('accepts a based mission aircraft and a fresh game', () => {
    expect(() => assertMissionAircraftBased(createNewGame(undefined, 'fixture-air-fresh', 'small'), 'seed-y')).not.toThrow();
    expect(() => assertMissionAircraftBased(withAircraft('wwii_fighter', { kind: 'city', cityId: 'city-1' }), 'seed-z')).not.toThrow();
  });
});
