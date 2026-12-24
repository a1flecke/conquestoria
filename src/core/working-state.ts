import type { GameState } from '@/core/types';
import type { Draft } from '@/core/types/immutability';

/** One level of `T` writable: a table's entries, a list's items, a record's fields. What they hold stays read-only. */
type WritableSlot<T> =
  T extends ReadonlyArray<infer V> ? V[]
  : T extends object ? { -readonly [K in keyof T]: T[K] }
  : T;

/**
 * A game state whose owner may write its slots and tables in place (#1976): `state.units[id] = next`,
 * `state.embargoes = next`. The records inside (a unit, a city, a civilization) stay immutable values, replaced whole.
 */
export type WorkingState = { -readonly [K in keyof GameState]: WritableSlot<GameState[K]> } & { idCounters: Draft<GameState['idCounters']> };

/**
 * A working copy of `state`: new slots and new tables around the same immutable records. Writing to it never reaches
 * `state`, and because records are replaced, never written, nothing deeper has to be copied.
 */
export function workingStateOf(state: GameState): WorkingState;
export function workingStateOf(state: object): object {
  return Object.fromEntries(Object.entries(state).map(([slot, value]: [string, unknown]) => [
    slot,
    Array.isArray(value) ? [...value] : value !== null && typeof value === 'object' ? { ...value } : value,
  ]));
}
