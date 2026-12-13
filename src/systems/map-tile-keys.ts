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
import type { HexCoord } from '@/core/types/hex';
import { hexKey, parseHexKey } from '@/systems/hex-utils';

let roundKeys: WeakMap<object, readonly string[]> | null = null;
let roundCoordKeys: WeakMap<object, CoordKeySlots> | null = null;
let roundOutpostKeys: WeakMap<object, readonly string[]> | null = null;

/** Per tile record, the last coordinate each slot was keyed from and the key built from it. */
interface CoordKeySlots {
  q: unknown[];
  r: unknown[];
  key: string[];
}

/** Runs `run` with tile key lists saved per record; nested calls share the outer one's saved lists. */
export function withMapTileKeyCache<T>(run: () => T): T {
  if (roundKeys) return run();
  roundKeys = new WeakMap();
  roundCoordKeys = new WeakMap();
  roundOutpostKeys = new WeakMap();
  try {
    return run();
  } finally {
    roundKeys = null;
    roundCoordKeys = null;
    roundOutpostKeys = null;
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

/**
 * #1956: keys of `tiles` whose `improvement === 'resource_outpost'`, cached per tile record inside
 * `withMapTileKeyCache`. `performEstablishOutpost` always allocates a new `tiles` record via spread, and
 * in-place clears only ever transition to `'none'` (never creating an outpost), so the cached list is
 * always an exact superset of current outposts; callers still check `tile.improvement === 'resource_outpost'`.
 */
export function mapResourceOutpostKeys(
  tiles: Readonly<Record<string, { readonly improvement?: string } | undefined>>,
): readonly string[] {
  if (!roundOutpostKeys) return mapTileKeys(tiles);
  let keys = roundOutpostKeys.get(tiles);
  if (!keys) {
    const outposts: string[] = [];
    for (const key of mapTileKeys(tiles)) {
      if (tiles[key]?.improvement === 'resource_outpost') outposts.push(key);
    }
    keys = outposts;
    roundOutpostKeys.set(tiles, keys);
  }
  return keys;
}

/** The key a tile's coordinate gives, the key a visibility map is read with: `hexKey(tile.coord ?? parseHexKey(key))`. */
export type MapTileCoordKey = (index: number, key: string, tile: { readonly coord?: HexCoord }) => string;

function coordKeyUncached(_index: number, key: string, tile: { readonly coord?: HexCoord }): string {
  return hexKey(tile.coord ?? parseHexKey(key));
}

/**
 * #1934: `hexKey(tile.coord ?? parseHexKey(key))` for the tile at `index` of `mapTileKeys(tiles)`, without building the
 * string again on every walk of the same record in a round (the last-seen refresh after every move and every known
 * map walk all 6,400 tiles). A saved key is used only while the tile's coordinate still has the `q` and `r` it was
 * built from, so a replaced tile, or one whose coordinate differs from its record key, is keyed afresh: the answer is
 * always the one the expression gives now. Outside a round nothing is saved.
 */
export function mapTileCoordKeys(tiles: Readonly<Record<string, unknown>>): MapTileCoordKey {
  if (!roundCoordKeys) return coordKeyUncached;
  let slots = roundCoordKeys.get(tiles);
  if (!slots) {
    slots = { q: [], r: [], key: [] };
    roundCoordKeys.set(tiles, slots);
  }
  const saved = slots;
  return (index, key, tile) => {
    const coord = tile.coord;
    if (!coord) return hexKey(parseHexKey(key));
    const savedKey = saved.key[index];
    if (savedKey !== undefined && saved.q[index] === coord.q && saved.r[index] === coord.r) return savedKey;
    const built = hexKey(coord);
    saved.q[index] = coord.q;
    saved.r[index] = coord.r;
    saved.key[index] = built;
    return built;
  };
}
