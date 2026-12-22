/**
 * A keyed record read that can find nothing. The compiler types `record[key]` as always present, so a guard on a sparse
 * record (a unit that may be gone, a tile outside a civ's known map) reads as redundant to the type-aware lint, and a
 * missing guard compiles. Reading through `entryOf` states in the type that the entry may be absent, so the guard is
 * required rather than flagged. Only own entries count: a key such as `constructor` is never an entry.
 */
export function entryOf<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** For total lookups only (e.g. a bounded array loop or the keys of this same record).
 * Sparse lookups use entryOf and handle absence at the caller. */
export function requireIndex<T extends object | string, K extends keyof T>(source: T, key: K): Exclude<T[K], undefined> {
  if (typeof source !== 'string' && !Object.hasOwn(source, key)) throw new RangeError(`Missing required entry at ${String(key)}`);
  const value = source[key];
  if (!isDefined(value)) throw new RangeError(`Undefined required entry at ${String(key)}`);
  return value;
}

function isDefined<T>(value: T): value is Exclude<T, undefined> {
  return value !== undefined;
}

/** `record` without `key`, as a new record; the input is never written. */
export function withoutEntry<V>(record: Readonly<Record<string, V>>, key: string): Record<string, V> {
  const { [key]: _removed, ...rest } = record;
  return rest;
}
