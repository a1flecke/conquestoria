/**
 * A record whose values are worked out when first read (#1934). Assigning units to plans asks for a unit's travel time
 * only while the unit is free and fits an open slot, and each time is a path search across the map.
 */
export function lazyRecord<T>(keys: readonly string[], compute: (key: string) => T): Record<string, T> {
  const record: Record<string, T> = {};
  for (const key of keys) {
    let saved: { value: T } | undefined;
    Object.defineProperty(record, key, {
      enumerable: true,
      configurable: true,
      get: () => (saved ??= { value: compute(key) }).value,
    });
  }
  return record;
}
