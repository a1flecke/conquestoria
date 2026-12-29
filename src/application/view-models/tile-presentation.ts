import { requireIndex } from '@/kernel/record-entry';
import type { GameMap, GameState, HexCoord, HexTile, TerrainType } from '@/core/types';
import { getVisibility, type LastSeenTilePresentation, type VisibilityMap } from '@/domain/visibility';
import { hexKey, mapNeighborEdges, wrapHexCoord } from '@/kernel/hex-utils';
import { resolveTileHasRail } from '@/domain/world';
import { getRoutePathBetween, isNavalRouteRunner } from '@/systems/trade-route-travel';

export function getChartedFreightPassage(tile: HexTile, viewer?: string, visibility?: VisibilityMap) {
  const passage = tile.freightPassage;
  if (!passage || !viewer || !visibility) return undefined;
  const seen = getVisibility(visibility, tile.coord);
  const canSeeWorks = passage.ownerId === viewer
    ? seen !== 'unexplored'
    : seen === 'visible' && passage.allowedOperatorIds.includes(viewer);
  return canSeeWorks && passage.approaches.every(coord => getVisibility(visibility, coord) !== 'unexplored')
    ? passage : undefined;
}

export interface FreightCoursePresentation {
  routeId: string;
  points: readonly HexCoord[];
}

/** A port-to-port estimate from charted terrain and the viewer's own surveyed works. */
export function getFreightCourseForViewer(state: GameState, viewer: string): FreightCoursePresentation | undefined {
  const project = state.freightProject;
  const viewerCiv = state.civilizations[viewer];
  const visibility = viewerCiv && !viewerCiv.isEliminated ? viewerCiv.visibility : undefined;
  if (!project || project.ownerId !== viewer || !visibility) return undefined;
  const home = state.cities[project.homeCityId];
  if (home?.owner !== viewer) return undefined;
  const navalRunners = new Map(Object.values(state.units).flatMap(unit =>
    unit.owner === viewer && unit.committedToRouteId && isNavalRouteRunner(unit)
      && Number.isFinite(unit.health) && unit.health > 0
      ? [[unit.committedToRouteId, unit] as const] : [],
  ));
  const routes = state.marketplace?.tradeRoutes.filter(candidate => candidate.fromCityId === home.id);
  const route = routes?.find(candidate => candidate.procurement?.orders.some(order => order.goodId === project.goodId)
    || candidate.manifest?.items.some(item => item.goodId === project.goodId))
    ?? routes?.find(candidate => navalRunners.has(candidate.id));
  if (!route) return undefined;

  const empty = { routeId: route.id, points: [] };
  const supplier = state.cities[route.toCityId];
  const runner = navalRunners.get(route.id);
  if (!supplier || !runner || route.paused || route.cancelPending || route.endpointLost) return empty;

  const tiles: Record<string, HexTile> = {};
  for (const [key, tile] of Object.entries(state.map.tiles)) {
    const seen = getVisibility(visibility, tile.coord);
    if (seen === 'visible') {
      tiles[key] = tile.freightPassage && !getChartedFreightPassage(tile, viewer, visibility)
        ? { ...tile, freightPassage: undefined } : tile;
    } else if (seen === 'fog') {
      const snapshot = visibility.lastSeen?.[key];
      if (snapshot) tiles[key] = { ...snapshot, freightPassage: getChartedFreightPassage(tile, viewer, visibility) };
    }
  }
  if (!tiles[hexKey(home.position)] || !tiles[hexKey(supplier.position)]) return empty;
  const chart = { ...state, map: { ...state.map, tiles } };
  const path = getRoutePathBetween(chart, runner, home.position, supplier.id);
  if (!path?.length) return empty;
  // Naval traders use the water beside the ports. Leave the city pins and names clear.
  const start = hexKey(requireIndex(path, 0)) === hexKey(home.position) ? 1 : 0;
  const end = hexKey(requireIndex(path, path.length - 1)) === hexKey(supplier.position) ? -1 : path.length;
  return { routeId: route.id, points: path.slice(start, end) };
}

export type TilePresentationKind = 'live' | 'last-seen' | 'unknown-fog' | 'unexplored';

export interface TilePresentation {
  kind: TilePresentationKind;
  tile: HexTile;
  hasRail: boolean;
}

function unknownTile(coord: HexCoord): HexTile {
  return {
    coord,
    terrain: 'grassland',
    elevation: 'lowland',
    resource: null,
    improvement: 'none',
    owner: null,
    improvementTurnsLeft: 0,
    hasRiver: false,
    wonder: null,
  };
}

function lastSeenToTile(snapshot: LastSeenTilePresentation): HexTile {
  return {
    coord: { ...snapshot.coord },
    terrain: snapshot.terrain,
    elevation: snapshot.elevation,
    resource: snapshot.resource,
    improvement: snapshot.improvement,
    owner: snapshot.owner,
    improvementTurnsLeft: snapshot.improvementTurnsLeft,
    hasRiver: snapshot.hasRiver,
    wonder: snapshot.wonder,
    hasRoad: snapshot.hasRoad,
  };
}

export function resolveTilePresentationForViewer(
  map: GameMap,
  visibility: VisibilityMap | undefined,
  renderCoord: HexCoord,
  completedTechsByCiv: Readonly<Record<string, readonly string[]>> = {},
): TilePresentation {
  const coord = map.wrapsHorizontally ? wrapHexCoord(renderCoord, map.width) : renderCoord;
  const key = hexKey(coord);
  const liveTile = map.tiles[key] ?? unknownTile(coord);
  const state = visibility ? getVisibility(visibility, coord) : 'visible';

  if (state === 'visible') {
    const hasRail = resolveTileHasRail(
      Boolean(liveTile.hasRoad),
      liveTile.owner,
      liveTile.owner ? completedTechsByCiv[liveTile.owner] : undefined,
    );
    return { kind: 'live', tile: liveTile, hasRail };
  }
  if (state === 'unexplored') return { kind: 'unexplored', tile: unknownTile(coord), hasRail: false };

  const snapshot = visibility?.lastSeen?.[key];
  if (snapshot) return { kind: 'last-seen', tile: lastSeenToTile(snapshot), hasRail: snapshot.hasRail ?? false };
  return { kind: 'unknown-fog', tile: unknownTile(coord), hasRail: false };
}

export type TerrainTransitionKind = 'shore' | 'canopy' | 'foothills' | 'snowline' | 'marsh' | 'volcanic-foothills';

export interface TerrainTransitionEdge {
  corner: number;
  kind: TerrainTransitionKind;
}

type NeighborTransitions = Partial<Record<TerrainType, TerrainTransitionKind>>;

const OPEN_LAND_TRANSITIONS: NeighborTransitions = { forest: 'canopy', jungle: 'canopy', swamp: 'marsh' };
const LAND_TRANSITIONS: Partial<Record<TerrainType, NeighborTransitions>> = {
  grassland: OPEN_LAND_TRANSITIONS,
  plains: OPEN_LAND_TRANSITIONS,
  hills: { mountain: 'foothills', volcanic: 'volcanic-foothills' },
  tundra: { snow: 'snowline' },
};

function coastTransition(neighbor: TerrainType): TerrainTransitionKind | undefined {
  if (neighbor === 'coast' || neighbor === 'ocean') return undefined;
  return neighbor === 'swamp' ? 'marsh' : 'shore';
}

export function terrainTransitionEdges(
  map: GameMap,
  visibility: VisibilityMap | undefined,
  tile: HexTile,
  presentation: TilePresentationKind,
): TerrainTransitionEdge[] {
  if (presentation !== 'live' && presentation !== 'last-seen') return [];
  const coast = tile.terrain === 'coast';
  const transitions = LAND_TRANSITIONS[tile.terrain];
  if (!coast && !transitions) return [];
  const edges: TerrainTransitionEdge[] = [];
  for (const { direction, neighbor } of mapNeighborEdges(map, tile.coord)) {
    const key = hexKey(neighbor);
    const seen = visibility ? getVisibility(visibility, neighbor) : 'visible';
    const terrain = seen === 'visible' ? map.tiles[key]?.terrain
      : seen === 'fog' ? visibility?.lastSeen?.[key]?.terrain : undefined;
    if (!terrain) continue;
    const kind = coast ? coastTransition(terrain) : transitions?.[terrain];
    if (kind) edges.push({ corner: (6 - direction) % 6, kind });
  }
  return edges;
}
