import type { GameMap } from '@/domain/world';
import type { Unit } from './unit.types';
import type { UnitType } from '@/core/types/unit-type';
import type { HexCoord } from '@/kernel/hex';
import { getRoundTerrainComponentsBucket, getRoundTerrainShapes, mapTileKeys } from '@/domain/world';
import { BinaryHeap } from '@/kernel/binary-heap';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import {
  getMovementStepCostFor,
  hasRoadMovementDiscount,
  isEnterableMovementTile,
  isPassableForParams,
  maxFiniteMovementStepCost,
  type MovementStepCostParams,
  movementStepCostParamsForType,
  type UnitMovementContext,
} from './movement-cost.queries';

/**
 * Cost-aware pathfinding (#1010 / #1042). "What is the cheapest route?" — A*
 * over the canonical step-cost model. Imports the cost module; it does NOT need
 * the legality module (a route is map + cost only; blocker legality is applied
 * by `validateUnitMove` / the movement-queries range BFS, not here).
 *
 * Cost-aware A* over the canonical movement-step cost model
 * (`getMovementStepCostFor`). Route selection minimises **movement points**, not
 * hex count, so a longer road detour that is cheaper in movement points wins
 * (#1042). Callers pass a `unit` (preferred) or a bare `unitType` so the same
 * road / terrain-override / tech model the executor consumes is optimised here;
 * a caller with neither still gets a road-aware `domain`-level cost.
 *
 * Heuristic: `minStepCost × mapDistance`. `minStepCost` is `0.5` when a
 * road-movement-discount tech is active (a road step can then cost 0.5) and `1`
 * otherwise — the smallest cost any single step can take. That keeps the
 * heuristic admissible *and* consistent (`h(n) − h(n′) ≤ minStepCost ≤
 * cost(n,n′)` for every edge), so the closed-set never locks in a worse path.
 *
 * Open set: a `BinaryHeap` (`./binary-heap`) with lazy deletion — a `g` improvement
 * pushes a fresh entry and the superseded one is skipped on pop. The heap comparator is
 * the total order `f` ascending, then `g` descending (higher `g` → closer to the goal →
 * fewer expansions), then `hexKey` ascending. This reproduces the pre-#1042-MR5
 * linear-scan selection **byte-for-byte** — same nodes expanded in the same order, same
 * `parents` chain — while dropping the O(V²) per-iteration scan. `referenceFindPath` in
 * `tests/domain/units/pathfinding-cost.test.ts` pins the equivalence over a seeded
 * randomized battery; routes resolve identically across runs and a save/reload because
 * the order depends only on `(f, g, hexKey)`, never on iteration or object identity.
 */
function terrainComponentKey(params: MovementStepCostParams): string | null {
  if (params.domain === 'air') return null;
  if (params.domain === 'naval') {
    return params.canEnterOcean ? 'naval:ocean' : 'naval:coast';
  }
  if (!params.terrainCostOverrides) return 'land:default';
  const overrides = Object.entries(params.terrainCostOverrides)
    .filter(([, cost]) => cost !== undefined && cost < Infinity)
    .map(([terrain]) => terrain)
    .sort()
    .join(',');
  return `land:${overrides}`;
}

/** Maps of one kind kept for reuse in a round: the real one and the known map of each civilization. */
const TERRAIN_SHAPE_LIMIT = 8;

/** Everything the connected components of a map are built from, with the components built from it. */
interface TerrainShape {
  readonly width: number;
  readonly height: number;
  readonly wrapsHorizontally: boolean;
  readonly keys: readonly string[];
  /** Per key: whether a unit of this kind can stand there. */
  readonly passable: Uint8Array;
  /** Per key: the tile's own coordinate, which its neighbors come from. */
  readonly q: Int32Array;
  readonly r: Int32Array;
  readonly components: Map<string, number>;
}

function sameShape(left: Omit<TerrainShape, 'components'>, right: Omit<TerrainShape, 'components'>): boolean {
  if (left.width !== right.width || left.height !== right.height
    || left.wrapsHorizontally !== right.wrapsHorizontally || left.keys.length !== right.keys.length) return false;
  for (let i = 0; i < left.keys.length; i++) {
    if (left.passable[i] !== right.passable[i] || left.q[i] !== right.q[i] || left.r[i] !== right.r[i]
      || left.keys[i] !== right.keys[i]) return false;
  }
  return true;
}

function getTerrainComponents(
  map: GameMap,
  costParams: MovementStepCostParams,
): Map<string, number> | null {
  const bucket = getRoundTerrainComponentsBucket(map.tiles);
  if (!bucket) return null;
  const key = terrainComponentKey(costParams);
  if (!key) return null;
  const cached = bucket.get(key);
  if (cached) return cached;

  const keys = mapTileKeys(map.tiles);
  const passable = new Uint8Array(keys.length);
  const q = new Int32Array(keys.length);
  const r = new Int32Array(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const tile = map.tiles[requireIndex(keys, i)];
    if (!tile) continue;
    q[i] = tile.coord.q;
    r[i] = tile.coord.r;
    passable[i] = (costParams.domain === 'naval'
      ? (tile.terrain === 'coast'
        || (tile.terrain === 'ocean' && Boolean(costParams.canEnterOcean))
        || Boolean(tile.freightPassage))
      : isPassableForParams(costParams, tile.terrain)) ? 1 : 0;
  }
  const shape = { width: map.width, height: map.height, wrapsHorizontally: map.wrapsHorizontally, keys, passable, q, r };
  const shapes = getRoundTerrainShapes<TerrainShape>(key);
  const known = shapes?.find(candidate => sameShape(candidate, shape));
  if (known) {
    bucket.set(key, known.components);
    return known.components;
  }

  const keyToIndex = new Map<string, number>();
  const passableKeys: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    if (passable[i] !== 1) continue;
    const tileKey = requireIndex(keys, i);
    keyToIndex.set(tileKey, passableKeys.length);
    passableKeys.push(tileKey);
  }

  // Union-Find over directed neighbor edges guarantees that even non-canonical
  // unwrapped keys on a wrapping map merge into their reachable component.
  const parent = new Int32Array(passableKeys.length);
  for (let i = 0; i < parent.length; i++) parent[i] = i;
  const find = (x: number): number => {
    let root = x;
    let nextRoot = parent[root];
    while (nextRoot !== undefined && nextRoot !== root) {
      root = nextRoot;
      nextRoot = parent[root];
    }
    let cur = x;
    let nextCur = parent[cur];
    while (nextCur !== undefined && nextCur !== root) {
      parent[cur] = root;
      cur = nextCur;
      nextCur = parent[cur];
    }
    return root;
  };

  for (let i = 0; i < passableKeys.length; i++) {
    const tile = map.tiles[requireIndex(passableKeys, i)];
    if (!tile) continue;
    const rootI = find(i);
    for (const neighbor of mapNeighbors(map, tile.coord)) {
      const j = keyToIndex.get(hexKey(neighbor));
      if (j === undefined) continue;
      const rootJ = find(j);
      if (rootI !== rootJ) parent[rootJ] = rootI;
    }
  }

  const components = new Map<string, number>();
  for (let i = 0; i < passableKeys.length; i++) {
    components.set(requireIndex(passableKeys, i), find(i) + 1);
  }
  bucket.set(key, components);
  if (shapes) {
    shapes.unshift({ ...shape, components });
    shapes.length = Math.min(shapes.length, TERRAIN_SHAPE_LIMIT);
  }
  return components;
}

export function findPath(
  from: HexCoord,
  to: HexCoord,
  map: GameMap,
  domain: 'land' | 'naval' | 'air' = 'land',
  // #998: `blockedHexKeys` is passed as plain hex-key data, never a `BlockingMapEntity` type or
  // an import from `movement-legality.queries.ts` — this module must stay below legality in the
  // movement-subsystem layering (`.claude/rules/movement-actions.md`). The one caller that
  // computes it (`movement-validation.queries.ts`) already guarantees `to` itself is unblocked
  // before ever calling here, but this function tolerates `to` being in the set anyway rather
  // than assume that guarantee — it only ever refuses a blocked hex as an intermediate waypoint.
  options: UnitMovementContext & {
    unit?: Pick<Unit, 'type' | 'owner'>;
    unitType?: UnitType;
    blockedHexKeys?: ReadonlySet<string>;
    // #871: owner ids whose territory this mover may not enter (from `getDeniedTerritoryOwners`).
    // Plain data for the same layering reason as `blockedHexKeys` -- this module never imports
    // `territorial-access.queries.ts`. Unlike `blockedHexKeys` it is enforced on the destination too: a
    // denied destination has no route at all.
    deniedOwnerIds?: ReadonlySet<string>;
    // #1837: a caller that will discard any route longer than `maxSteps` steps. The result is
    // exactly the unbounded route when it has at most `maxSteps` steps, and `null` otherwise;
    // the bound only lets the search stop early. Every step costs at most
    // `maxFiniteMovementStepCost`, so such a route costs at most `maxSteps` times that, and with
    // the consistent heuristic every node on it has f within that ceiling: skipping nodes above
    // it removes nothing that could be expanded before the goal.
    maxSteps?: number;
    // #1864: a caller that will discard any route costing more than `maxCost` movement points.
    // The result is exactly the unbounded route when it costs at most `maxCost`, and `null`
    // otherwise. With the consistent heuristic, f never exceeds the cost of any route through a
    // node, so a node with f above `maxCost` lies on no route that fits and is never expanded.
    maxCost?: number;
  } = {},
): HexCoord[] | null {
  const toKey = hexKey(to);
  const toTile = map.tiles[toKey];
  if (!toTile) return null;

  const costParams = movementStepCostParamsForType(
    options.unit?.type ?? options.unitType,
    domain,
    {
      completedTechs: options.completedTechs,
      freightPassageVisibility: options.freightPassageVisibility,
      owner: options.unit?.owner,
    },
  );
  if (!isEnterableMovementTile(costParams, toTile)) return null;
  const deniedOwners = options.deniedOwnerIds;
  if (deniedOwners && toTile.owner && deniedOwners.has(toTile.owner)) return null;

  const startKey = hexKey(from);
  if (startKey === toKey) return [from];

  const minStepCost = minimumStepCost(costParams.domain, costParams.completedTechs ?? []);
  const EPS = 1e-9;
  const maxSteps = options.maxSteps;
  const maxCost = options.maxCost;
  const costCeiling = Math.min(
    maxSteps === undefined ? Infinity : maxSteps * maxFiniteMovementStepCost(costParams),
    maxCost ?? Infinity,
  );
  const startHeuristic = minStepCost * mapDistance(map, from, to);
  if (startHeuristic > costCeiling + EPS) return null;

  const components = getTerrainComponents(map, costParams);
  if (components) {
    const startComp = components.get(startKey);
    const toComp = components.get(toKey);
    if (startComp !== undefined && toComp !== undefined && startComp !== toComp) {
      return null;
    }
  }

  interface OpenNode { key: string; g: number; f: number; }

  // Ordered on the EXACT pre-MR5 tie-break: f ascending, then g descending (higher g ⇒
  // closer to the goal ⇒ fewer expansions), then hexKey ascending. EPS is identical to the
  // incumbent; every genuine cost here is a 0.5-multiple, so the EPS band never spans two
  // distinct values and this is a well-defined total order.
  const heap = new BinaryHeap<OpenNode>((a, b) => {
    if (a.f < b.f - EPS) return -1;
    if (b.f < a.f - EPS) return 1;
    if (a.g > b.g + EPS) return -1;
    if (b.g > a.g + EPS) return 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  const parents = new Map<string, string>();
  const gScore = new Map<string, number>();
  const closedSet = new Set<string>();
  const coords = new Map<string, HexCoord>();

  const heuristicFrom = (coord: HexCoord): number => (mapDistance(map, coord, to));

  gScore.set(startKey, 0);
  coords.set(startKey, from);
  heap.push({ key: startKey, g: 0, f: startHeuristic });

  while (heap.size > 0) {
    const current = heap.pop()!;

    // Lazy deletion: when a node's g improves we push a fresh entry and leave the old one.
    // A stale entry for a key always has strictly higher f than its replacement (h is fixed,
    // g only decreases), so the fresh entry always pops first; this skip only ever discards
    // an already-superseded entry. It also subsumes any "already closed" case: a node closes
    // at its optimal g, the strict-improvement relaxation gate never re-pushes it, and every
    // pre-close entry it still holds has g strictly above that optimum — so a closed node is
    // never expanded twice without a separate closed-set guard here.
    if (current.g > (gScore.get(current.key) ?? Infinity) + EPS) continue;

    // Goal check strictly AFTER the stale-g skip: a fresh toKey pop is the global (f, g, key)
    // minimum, so for the consistent heuristic the goal is settled and `parents` is final.
    if (current.key === toKey) {
      const path: HexCoord[] = [];
      let key: string | null = current.key;
      while (key) {
        path.unshift(coords.get(key)!);
        key = parents.get(key) ?? null;
      }
      if (maxSteps !== undefined && path.length - 1 > maxSteps) return null;
      if (maxCost !== undefined && current.g > maxCost + EPS) return null;
      return path;
    }

    closedSet.add(current.key);
    const currentCoord = coords.get(current.key)!;

    const neighbors = mapNeighbors(map, currentCoord);
    for (const neighbor of neighbors) {
      const nKey = hexKey(neighbor);
      if (closedSet.has(nKey)) continue;

      const tile = map.tiles[nKey];
      if (!tile) continue;
      if (nKey !== toKey && options.blockedHexKeys?.has(nKey)) continue;
      if (deniedOwners && tile.owner && deniedOwners.has(tile.owner)) continue;
      const stepCost = getMovementStepCostFor(costParams, map, currentCoord, neighbor);
      if (stepCost === Infinity) continue;

      const tentativeG = current.g + stepCost;
      if (tentativeG < (gScore.get(nKey) ?? Infinity) - EPS) {
        const f = tentativeG + minStepCost * heuristicFrom(neighbor);
        // Above the ceiling no route through here can be returned; record nothing, so a later,
        // cheaper relaxation of this node behaves exactly as in the unbounded search.
        if (f > costCeiling + EPS) continue;
        parents.set(nKey, current.key);
        gScore.set(nKey, tentativeG);
        coords.set(nKey, neighbor);
        heap.push({ key: nKey, g: tentativeG, f });
      }
    }
  }

  return null;
}

/**
 * The least any single step can cost a mover in `domain`: 0.5 on a discounted road, else 1. Times
 * the hex distance it is a lower bound on a route's cost (and `findPath`'s heuristic).
 */
export function minimumStepCost(
  domain: 'land' | 'naval' | 'air',
  completedTechs: readonly string[],
): number {
  return domain === 'land' && hasRoadMovementDiscount(completedTechs) ? 0.5 : 1;
}

/**
 * #1864: the movement points a route costs under the same cost model `findPath` minimises
 * (pass the same `domain` and options). A one-tile route costs 0.
 */
export function getPathMovementCost(
  path: readonly HexCoord[],
  map: GameMap,
  domain: 'land' | 'naval' | 'air' = 'land',
  options: UnitMovementContext & {
    unit?: Pick<Unit, 'type' | 'owner'>;
    unitType?: UnitType;
  } = {},
): number {
  const costParams = movementStepCostParamsForType(
    options.unit?.type ?? options.unitType,
    domain,
    {
      completedTechs: options.completedTechs,
      freightPassageVisibility: options.freightPassageVisibility,
      owner: options.unit?.owner,
    },
  );
  let cost = 0;
  for (let i = 1; i < path.length; i++) {
    cost += getMovementStepCostFor(costParams, map, requireIndex(path, i - 1), requireIndex(path, i));
  }
  return cost;
}

/**
 * Trade Routes Overhaul (#553 MR1/4). Cities are never founded on ocean/coast terrain
 * (see map-generator.ts's start-terrain filter) — they sit on land tiles that are merely
 * *adjacent* to water, matching `isCityCoastal`'s neighbor check in coast.queries.ts. Plain
 * `findPath(..., 'naval')` requires the destination tile itself to be ocean/coast, so it
 * can never reach a real coastal city's own tile. This wraps `findPath` so naval-domain
 * callers path to the nearest ocean/coast neighbor of the city (docking) and then treat
 * the city tile as one final step, while land/air callers behave exactly like `findPath`.
 *
 * `options` is forwarded verbatim to `findPath`, so a land caravan or unit routed
 * to a city optimises the same road / terrain / tech cost model as a plain
 * `findPath` call (#1042).
 */
export function findPathToCity(
  from: HexCoord,
  cityPosition: HexCoord,
  map: GameMap,
  domain: 'land' | 'naval' | 'air' = 'land',
  options: UnitMovementContext & {
    unit?: Pick<Unit, 'type' | 'owner'>;
    unitType?: UnitType;
    deniedOwnerIds?: ReadonlySet<string>;
    blockedHexKeys?: ReadonlySet<string>;
  } = {},
): HexCoord[] | null {
  // A channel across a land hex provides transit, leaving city service on the existing coast.
  const direct = domain === 'naval' && map.tiles[hexKey(cityPosition)]?.freightPassage
    ? null
    : findPath(from, cityPosition, map, domain, options);
  if (direct) return direct;
  if (domain !== 'naval') return null;

  const neighbors = mapNeighbors(map, cityPosition);

  let best: HexCoord[] | null = null;
  for (const neighbor of neighbors) {
    const tile = map.tiles[hexKey(neighbor)];
    if (!tile || (tile.terrain !== 'ocean' && tile.terrain !== 'coast')) continue;
    const path = findPath(from, neighbor, map, 'naval', options);
    // Naval steps are uniform cost 1, so shortest hop count is also cheapest.
    if (path && (!best || path.length < best.length)) best = path;
  }
  return best ? [...best, cityPosition] : null;
}
