import type { GameMap, GameState, HexCoord, HexTile, LastSeenTilePresentation, VisibilityMap } from '@/core/types';
import { getVisibility } from '@/systems/fog-of-war';
import { hexKey, wrapHexCoord } from '@/systems/hex-utils';
import { resolveTileHasRail } from '@/systems/road-network';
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
  const visibility = state.civilizations[viewer]?.visibility;
  if (!project || project.ownerId !== viewer || !visibility) return undefined;
  const home = state.cities[project.homeCityId];
  if (home?.owner !== viewer) return undefined;
  const route = state.marketplace?.tradeRoutes.find(candidate => candidate.fromCityId === home.id
    && (candidate.procurement?.orders.some(order => order.goodId === project.goodId)
      || candidate.manifest?.items.some(item => item.goodId === project.goodId)));
  if (!route) return undefined;

  const empty = { routeId: route.id, points: [] };
  const supplier = state.cities[route.toCityId];
  const runner = Object.values(state.units).find(unit => unit.owner === viewer && unit.committedToRouteId === route.id);
  if (!supplier || !runner || !isNavalRouteRunner(runner)
    || route.paused || route.cancelPending || route.endpointLost) return empty;

  const tiles: GameState['map']['tiles'] = {};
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
  return { routeId: route.id, points: getRoutePathBetween(chart, runner, home.position, supplier.id) ?? [] };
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
  completedTechsByCiv: Record<string, string[]> = {},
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
