/**
 * The keys of a map's tile record, listed once per round (#1934).
 *
 * Walking a 6,400-tile record with `for…in`, `Object.values` or `Object.entries` makes the engine collect and order
 * every key again on each walk; a large-map AI round does that thousands of times (resource access, the last-seen
 * refresh after every move, known maps, visible territory). Indexing the record through a saved key list is about
 * five times faster and visits the same keys in the same order: `Object.keys` is that order.
 *
 * The list is saved only while `withMapTileKeyCache` runs, which `runCompletedRound` does for a whole round. Inside a
 * round the game replaces tiles (`tiles[key] = { ...tile, … }`) and copies records, but never adds or deletes a key in
 * an existing record: a map's tile keys are fixed when it is generated. Outside a round (the UI, tests that build a
 * map tile by tile) nothing is saved and every call lists the record afresh.
 */
let roundKeys: WeakMap<object, readonly string[]> | null = null;

/** Runs `run` with tile key lists saved per record; nested calls share the outer one's saved lists. */
export function withMapTileKeyCache<T>(run: () => T): T {
  if (roundKeys) return run();
  roundKeys = new WeakMap();
  try {
    return run();
  } finally {
    roundKeys = null;
  }
}

/** The record's own keys in `Object.keys` order (equal to `for…in` and `Object.values` order for a tile record). */
export function mapTileKeys(tiles: Readonly<Record<string, unknown>>): readonly string[] {
  if (!roundKeys) return Object.keys(tiles);
  let keys = roundKeys.get(tiles);
  if (!keys) {
    keys = Object.keys(tiles);
    roundKeys.set(tiles, keys);
  }
  return keys;
}
