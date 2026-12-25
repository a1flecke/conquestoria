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
import type { HexCoord } from '@/kernel/hex';
import { hexKey, parseHexKey } from '@/kernel/hex-utils';

interface RoundTileCache {
  readonly keys: WeakMap<object, readonly string[]>;
  readonly coordKeys: WeakMap<object, CoordKeySlots>;
  readonly outpostKeys: WeakMap<object, readonly string[]>;
  readonly resourceKeys: WeakMap<object, readonly string[]>;
  readonly unitBuckets: WeakMap<object, Map<string, readonly OccupiedUnitEntry[]>>;
  readonly civResources: WeakMap<object, Map<string, readonly string[]>>;
  readonly roadConnectivity: WeakMap<object, Map<string, readonly string[]>>;
  readonly terrainComponents: WeakMap<object, Map<string, Map<string, number>>>;
  readonly terrainShapes: Map<string, unknown[]>;
}

let activeRoundCache: RoundTileCache | null = null;

function createRoundTileCache(): RoundTileCache {
  return {
    keys: new WeakMap(),
    coordKeys: new WeakMap(),
    outpostKeys: new WeakMap(),
    resourceKeys: new WeakMap(),
    unitBuckets: new WeakMap(),
    civResources: new WeakMap(),
    roadConnectivity: new WeakMap(),
    terrainComponents: new WeakMap(),
    terrainShapes: new Map(),
  };
}

export interface OccupiedUnitEntry {
  readonly id: string;
  readonly owner: string;
  readonly position: HexCoord;
  readonly transportId?: string;
}

/** Per tile record, the last coordinate each slot was keyed from and the key built from it. */
interface CoordKeySlots {
  q: unknown[];
  r: unknown[];
  key: string[];
}

/** Runs `run` with tile key lists saved per record; nested calls share the outer one's saved lists. */
export function withMapTileKeyCache<T>(run: () => T): T {
  if (activeRoundCache) return run();
  activeRoundCache = createRoundTileCache();
  try {
    return run();
  } finally {
    activeRoundCache = null;
  }
}

/** The record's own keys in `Object.keys` order (equal to `for…in` and `Object.values` order for a tile record). */
export function mapTileKeys(tiles: Readonly<Record<string, unknown>>): readonly string[] {
  if (!activeRoundCache) return Object.keys(tiles);
  let keys = activeRoundCache.keys.get(tiles);
  if (!keys) {
    keys = Object.keys(tiles);
    activeRoundCache.keys.set(tiles, keys);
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
  if (!activeRoundCache) return mapTileKeys(tiles);
  let keys = activeRoundCache.outpostKeys.get(tiles);
  if (!keys) {
    const outposts: string[] = [];
    for (const key of mapTileKeys(tiles)) {
      if (tiles[key]?.improvement === 'resource_outpost') outposts.push(key);
    }
    keys = outposts;
    activeRoundCache.outpostKeys.set(tiles, keys);
  }
  return keys;
}

/**
 * #2252: keys of `tiles` carrying a non-null `resource`, cached per tile record inside `withMapTileKeyCache`
 * in `mapTileKeys` (`Object.keys`) order. Resource deposits on an existing `tiles` record never appear in place
 * without replacing the `tiles` record; callers still validate `tile.resource` against known definitions.
 */
export function mapResourceTileKeys(
  tiles: Readonly<Record<string, { readonly resource?: string | null } | undefined>>,
): readonly string[] {
  if (!activeRoundCache) return mapTileKeys(tiles);
  let keys = activeRoundCache.resourceKeys.get(tiles);
  if (!keys) {
    const resources: string[] = [];
    for (const key of mapTileKeys(tiles)) {
      const resource = tiles[key]?.resource;
      if (resource !== null && resource !== undefined) resources.push(key);
    }
    keys = resources;
    activeRoundCache.resourceKeys.set(tiles, keys);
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
  if (!activeRoundCache) return coordKeyUncached;
  let slots = activeRoundCache.coordKeys.get(tiles);
  if (!slots) {
    slots = { q: [], r: [], key: [] };
    activeRoundCache.coordKeys.set(tiles, slots);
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

/**
 * #1956: spatial index of non-transported units by `hexKey(unit.position)`, cached per `units` record
 * inside `withMapTileKeyCache`. Eliminates O(units) scans in per-tile predicates such as
 * `isResourceTileDeniedByHostileOccupation`. Returns null outside a round cache.
 */
export function mapUnitsByHexKey(
  units: Readonly<Record<string, OccupiedUnitEntry | undefined>> | undefined,
): ReadonlyMap<string, readonly OccupiedUnitEntry[]> | null {
  if (!activeRoundCache || !units) return null;
  let buckets = activeRoundCache.unitBuckets.get(units);
  if (!buckets) {
    const built = new Map<string, OccupiedUnitEntry[]>();
    for (const id in units) {
      const unit = units[id];
      if (!unit || unit.transportId) continue;
      const key = hexKey(unit.position);
      const list = built.get(key);
      if (list) list.push(unit);
      else built.set(key, [unit]);
    }
    buckets = built;
    activeRoundCache.unitBuckets.set(units, buckets);
  }
  return buckets;
}

/**
 * #1956: round-scoped memo for `getCivAvailableResources(state, civId)` keyed by immutable `state`
 * object identity and `civId`. Returns null outside `withMapTileKeyCache`.
 */
export function getRoundCivResourcesBucket(state: object): Map<string, readonly string[]> | null {
  if (!activeRoundCache) return null;
  let byCiv = activeRoundCache.civResources.get(state);
  if (!byCiv) {
    byCiv = new Map();
    activeRoundCache.civResources.set(state, byCiv);
  }
  return byCiv;
}

/**
 * #1956: round-scoped memo for `getCitiesConnectedToCapital(state, civId, policy)` keyed by
 * `state.map.tiles` identity and `(civId, policy, capital, own-city positions)`. Returns null outside
 * `withMapTileKeyCache`.
 */
export function getRoundRoadConnectivityBucket(tiles: object): Map<string, readonly string[]> | null {
  if (!activeRoundCache) return null;
  let byKey = activeRoundCache.roadConnectivity.get(tiles);
  if (!byKey) {
    byKey = new Map();
    activeRoundCache.roadConnectivity.set(tiles, byKey);
  }
  return byKey;
}

/**
 * #1956: round-scoped terrain connected-component cache keyed by `map.tiles` object identity inside
 * `withMapTileKeyCache`. Terrain types never mutate in place during an AI round, so pathfinding can
 * reject unreachable cross-island or cross-sea queries in O(1) without expanding the whole component.
 */
export function getRoundTerrainComponentsBucket(tiles: object): Map<string, Map<string, number>> | null {
  if (!activeRoundCache) return null;
  let byKey = activeRoundCache.terrainComponents.get(tiles);
  if (!byKey) {
    byKey = new Map();
    activeRoundCache.terrainComponents.set(tiles, byKey);
  }
  return byKey;
}

/**
 * #2304: what was built from a map's passable tiles, shared by every record of the round with the same ones. A round
 * makes a new tile record for each improvement, road and known map, and hardly any of them changes where a unit can
 * go. The caller compares the tiles themselves before it reuses an entry. Returns null outside `withMapTileKeyCache`.
 */
export function getRoundTerrainShapes<Shape>(componentKey: string): Shape[] | null {
  if (!activeRoundCache) return null;
  let shapes = activeRoundCache.terrainShapes.get(componentKey);
  if (!shapes) {
    shapes = [];
    activeRoundCache.terrainShapes.set(componentKey, shapes);
  }
  return shapes as Shape[];
}
