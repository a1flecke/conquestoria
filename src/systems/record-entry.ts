/**
 * A keyed record read that can find nothing. The compiler types `record[key]` as always present, so a guard on a sparse
 * record (a unit that may be gone, a tile outside a civ's known map) reads as redundant to the type-aware lint, and a
 * missing guard compiles. Reading through `entryOf` states in the type that the entry may be absent, so the guard is
 * required rather than flagged. Only own entries count: a key such as `constructor` is never an entry.
 */
export function entryOf<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
