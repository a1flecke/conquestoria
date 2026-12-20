// #1976: game state is an immutable value; writing in place needs a value you own.
//
// A system takes state and returns a new state, so its input is properly read-only. A domain type is declared
// `readonly` all the way down (fields, arrays, maps, sets, index signatures). The one writable form is a `Draft`, and
// the only way to get one is to own it:
//   - `draftOf(value)` clones, so writing to the draft can never reach published state;
//   - a function that creates a new value returns it as a `Draft` (it belongs to the caller).
// A `Draft<T>` is assignable to `T`, so a finished draft is returned or committed as is. A `T` is not assignable to
// `Draft<T>` (a readonly array or map is not a mutable one), so passing state you do not own to a function that writes
// in place is a compile error. `scripts/immutable-state-ratchet.mjs` counts the writable members still reachable from
// `GameState` (shrink-only) and refuses any cast to `Draft`. Rule: `.claude/rules/immutable-state.md`.

/** `T` with every field, array, map, set and index signature read-only, recursively. Functions are left alone. */
export type DeepReadonly<T> =
  T extends (...args: never[]) => unknown ? T
  : T extends ReadonlyMap<infer K, infer V> ? ReadonlyMap<DeepReadonly<K>, DeepReadonly<V>>
  : T extends ReadonlySet<infer V> ? ReadonlySet<DeepReadonly<V>>
  : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
  : T;

/** The writable form of `T`, recursively: what an owner of a fresh copy may write to. */
export type Draft<T> =
  T extends (...args: never[]) => unknown ? T
  : T extends ReadonlyMap<infer K, infer V> ? Map<Draft<K>, Draft<V>>
  : T extends ReadonlySet<infer V> ? Set<Draft<V>>
  : T extends object ? { -readonly [K in keyof T]: Draft<T[K]> }
  : T;

/**
 * A deep copy the caller owns and may write to in place. The copy shares nothing with `value`, so a frozen published
 * state stays untouched, and the copy is never frozen.
 */
export function draftOf<T>(value: T): Draft<T>;
export function draftOf(value: unknown): unknown {
  return structuredClone(value);
}
