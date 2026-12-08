import { describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import { assertPlainSaveData, isWriteToFrozenState } from './ai-playability-fixture';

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
