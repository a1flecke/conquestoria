import type { GameState, HexTile, TerrainType } from '@/core/types';
import { MINOR_CIV_DEFINITIONS } from '@/domain/civs';
import { getFortificationTier, RESOURCE_TECH } from '@/domain/resources';
import { getVisibility, type VisibilityMap } from '@/domain/visibility';
import {
  createPlayerViewCache,
  projectPlayerView,
  type PlayerViewCache,
} from '@/engine/views';
import { hexKey, mapHexesInRange, mapNeighborEdges } from '@/kernel/hex-utils';
import { getKnownAirDefenseProviders } from '@/systems/air-defense-system';
import { EMPTY_BORDER_TENSION_PRESENTATION, getBorderTensionPresentationForViewer } from '@/domain/diplomacy';
import { getHerdRoutePresentationForViewer } from '@/systems/stampede-route-system';
import { getSupplyOverlayPresentationForViewer } from '@/systems/supply-overlay-presentation';
import { civTypeToFaction } from './civilization-visual-family';
import {
  getChartedFreightPassage,
  getFreightCourseForViewer,
  type TerrainTransitionEdge,
  type TerrainTransitionKind,
} from './tile-presentation';
import {
  projectBreachedCityMarkers,
  projectPirateHeadquarters,
  projectRenderCities,
} from './map-render-view-cities';
import { buildRenderAssetDemand, projectRenderUnits } from './map-render-view-units';
import type {
  MapRenderView,
  RenderFreightPassage,
  RenderMapMeta,
  RenderMinorCivTerritoryView,
  RenderRiverSegment,
  RenderTileView,
  RenderTradeRouteView,
} from './map-render-view.types';

export interface MapRenderViewOptions {
  readonly viewerId?: string;
  readonly includeSupplyOverlay?: boolean;
  readonly selectedPirateFactionId?: string | null;
}

interface MapRenderCacheEntry {
  readonly stateRef: GameState;
  readonly viewerId: string;
  readonly revisionKey: string;
  readonly includeSupplyOverlay: boolean;
  readonly selectedPirateFactionId: string | null;
  readonly tiles: Readonly<Record<string, RenderTileView>>;
  readonly view: MapRenderView;
}

export interface MapRenderViewCache {
  readonly playerViewCache: PlayerViewCache;
  readonly entries: Map<string, MapRenderCacheEntry>;
}

export function createMapRenderViewCache(): MapRenderViewCache {
  return {
    playerViewCache: createPlayerViewCache(),
    entries: new Map(),
  };
}

function buildProjectedTile(
  state: GameState,
  viewerId: string,
  viewerVisibility: VisibilityMap,
  viewerTechs: ReadonlySet<string>,
  villageKeys: ReadonlySet<string>,
  lairGlyphs: ReadonlyMap<string, string>,
  projectedCityKeys: ReadonlySet<string>,
  playerTile: MapRenderView['playerView']['tiles'][string],
  key: string,
): RenderTileView {
  const rawTile: HexTile | undefined = state.map.tiles[key];
  const rawPassage = rawTile ? getChartedFreightPassage(rawTile, viewerId, viewerVisibility) : undefined;
  const freightPassage: RenderFreightPassage | undefined = rawPassage
    ? {
        approaches: [{ ...rawPassage.approaches[0] }, { ...rawPassage.approaches[1] }],
        open: rawPassage.open,
      }
    : undefined;

  if (playerTile.visibility === 'visible') {
    const resource = playerTile.resource && viewerTechs.has(RESOURCE_TECH[playerTile.resource] ?? '')
      ? playerTile.resource
      : null;
    const owner = playerTile.owner;
    const ownerCompleted = owner ? state.civilizations[owner]?.techState.completed : undefined;
    const fortTier: 'fort' | 'citadel' = getFortificationTier(ownerCompleted ?? []).id;
    const isDevastated = rawTile?.devastatedUntilTurn !== undefined && rawTile.devastatedUntilTurn > state.turn;
    const lairGlyph = lairGlyphs.get(key);
    return {
      visibility: 'visible',
      presentationKind: 'live',
      coord: { ...playerTile.coord },
      terrain: playerTile.terrain,
      elevation: playerTile.elevation,
      resource,
      improvement: playerTile.improvement,
      improvementTurnsLeft: playerTile.improvementTurnsLeft,
      fortTier,
      owner,
      showOwnerBorder: Boolean(owner),
      hasRiver: playerTile.hasRiver,
      wonder: playerTile.wonder,
      hasRoad: playerTile.hasRoad,
      roadTurnsLeft: rawTile?.roadTurnsLeft ?? 0,
      hasRail: playerTile.hasRail,
      isDevastated,
      isVillage: villageKeys.has(key),
      ...(lairGlyph !== undefined ? { lairGlyph } : {}),
      ...(freightPassage ? { freightPassage } : {}),
      hasProjectedCity: projectedCityKeys.has(key),
    };
  }

  const obs = playerTile.observation;
  if (!obs) {
    return {
      visibility: 'fog',
      presentationKind: 'unknown-fog',
      coord: { ...playerTile.coord },
      terrain: 'grassland',
      elevation: 'lowland',
      resource: null,
      improvement: 'none',
      improvementTurnsLeft: 0,
      fortTier: 'fort',
      owner: null,
      showOwnerBorder: false,
      hasRiver: false,
      wonder: null,
      hasRoad: false,
      roadTurnsLeft: 0,
      hasRail: false,
      isDevastated: false,
      isVillage: false,
      ...(freightPassage ? { freightPassage } : {}),
      hasProjectedCity: false,
    };
  }

  const resource = obs.resource && viewerTechs.has(RESOURCE_TECH[obs.resource] ?? '')
    ? obs.resource
    : null;
  return {
    visibility: 'fog',
    presentationKind: 'last-seen',
    coord: { ...playerTile.coord },
    terrain: obs.terrain,
    elevation: obs.elevation,
    resource,
    improvement: obs.improvement,
    improvementTurnsLeft: obs.improvementTurnsLeft,
    fortTier: 'fort',
    owner: obs.owner,
    showOwnerBorder: Boolean(obs.owner),
    hasRiver: obs.hasRiver,
    wonder: obs.wonder,
    hasRoad: obs.hasRoad,
    roadTurnsLeft: 0,
    hasRail: obs.hasRail,
    isDevastated: false,
    isVillage: false,
    ...(freightPassage ? { freightPassage } : {}),
    hasProjectedCity: projectedCityKeys.has(key),
  };
}

function projectChartedRivers(
  state: GameState,
  tiles: Readonly<Record<string, RenderTileView>>,
): RenderRiverSegment[] {
  const rivers: RenderRiverSegment[] = [];
  for (const river of state.map.rivers) {
    const fromTile = tiles[hexKey(river.from)];
    const toTile = tiles[hexKey(river.to)];
    const fromCharted = fromTile?.presentationKind === 'live' || fromTile?.presentationKind === 'last-seen';
    const toCharted = toTile?.presentationKind === 'live' || toTile?.presentationKind === 'last-seen';
    if (!fromCharted && !toCharted) continue;
    rivers.push({ from: { ...river.from }, to: { ...river.to } });
  }
  return rivers;
}

function projectMinorCivTerritories(
  state: GameState,
  viewerId: string,
  viewerVisibility: VisibilityMap,
): RenderMinorCivTerritoryView[] {
  const territories: RenderMinorCivTerritoryView[] = [];
  const mapBounds = {
    width: state.map.width,
    height: state.map.height,
    wrapsHorizontally: Boolean(state.map.wrapsHorizontally),
  };
  for (const mc of Object.values(state.minorCivs)) {
    if (mc.isDestroyed) continue;
    const city = state.cities[mc.cityId];
    if (!city) continue;
    const def = MINOR_CIV_DEFINITIONS.find(d => d.id === mc.definitionId);
    if (!def) continue;
    const coords = mapHexesInRange(mapBounds, city.position, 2).filter(hex => {
      const vis = getVisibility(viewerVisibility, hex);
      return mc.id === viewerId ? (vis === 'visible' || vis === 'fog') : vis === 'visible';
    });
    if (coords.length === 0) continue;
    territories.push({
      minorCivId: mc.id,
      color: def.color,
      coords,
    });
  }
  return territories;
}

function projectTradeRoutes(
  state: GameState,
  viewerId: string,
  viewerVisibility: VisibilityMap,
  freightCourseRouteId: string | undefined,
): RenderTradeRouteView[] {
  const routes = state.marketplace?.tradeRoutes;
  if (!routes?.length) return [];
  const projected: RenderTradeRouteView[] = [];
  for (const route of routes) {
    if (freightCourseRouteId && freightCourseRouteId === route.id) continue;
    const fromCity = state.cities[route.fromCityId];
    const toCity = state.cities[route.toCityId];
    if (!fromCity || !toCity) continue;
    if (fromCity.owner !== viewerId) continue;
    if (
      getVisibility(viewerVisibility, fromCity.position) === 'unexplored'
      || getVisibility(viewerVisibility, toCity.position) === 'unexplored'
    ) {
      continue;
    }
    projected.push({
      id: route.id,
      from: { ...fromCity.position },
      to: { ...toCity.position },
    });
  }
  return projected;
}

/**
 * Projects a complete, strictly viewer-scoped `MapRenderView` backed by M3.1's `PlayerViewCache`.
 * Normal play cannot select observer mode: an absent or unknown viewer yields an empty view.
 */
export function projectMapRenderView(
  state: GameState,
  cache?: MapRenderViewCache,
  options: MapRenderViewOptions = {},
): MapRenderView {
  const viewerId = options.viewerId ?? state.currentPlayer;
  const includeSupplyOverlay = options.includeSupplyOverlay ?? false;
  const selectedPirateFactionId = options.selectedPirateFactionId ?? null;
  const campaignKey = state.playthroughId ?? state.gameId ?? null;
  const scopeKey = `${campaignKey ?? 'no-campaign'}::${viewerId}`;

  const playerProjection = projectPlayerView(state, viewerId, cache?.playerViewCache);
  const { view: playerView } = playerProjection;
  const previous = cache?.entries.get(scopeKey);

  if (
    previous
    && previous.stateRef === state
    && previous.revisionKey === playerProjection.revisionKey
    && previous.includeSupplyOverlay === includeSupplyOverlay
    && previous.selectedPirateFactionId === selectedPirateFactionId
  ) {
    return {
      ...previous.view,
      dirtyTileKeys: [],
      reusedPlayerView: true,
      reusedTileCount: Object.keys(previous.tiles).length,
      rebuiltTileCount: 0,
    };
  }

  const mapMeta: RenderMapMeta = {
    width: playerView.map.width,
    height: playerView.map.height,
    wrapsHorizontally: playerView.map.wrapsHorizontally,
  };

  const viewerCiv = state.civilizations[viewerId];
  const viewerVisibility = viewerCiv?.visibility;

  // Fail closed: no observer mode when viewer or its visibility map does not exist.
  if (!playerView.viewerExists || !viewerVisibility) {
    const emptyView: MapRenderView = {
      kind: 'map',
      viewerId,
      viewerExists: false,
      gameId: state.gameId,
      campaignKey,
      turn: state.turn,
      revisionKey: playerProjection.revisionKey,
      revisionNumber: playerProjection.revisionNumber,
      dirtyTileKeys: playerProjection.dirtyTileKeys,
      reusedPlayerView: playerProjection.reusedView,
      reusedTileCount: playerProjection.reusedTileCount,
      rebuiltTileCount: playerProjection.rebuiltTileCount,
      map: mapMeta,
      tiles: {},
      tileDrawOrder: [],
      rivers: [],
      minorCivTerritories: [],
      colorLookup: { barbarian: '#8b4513' },
      factionLookup: {},
      units: {},
      cities: [],
      tradeRoutes: [],
      freightCourse: undefined,
      pirateHeadquarters: { entities: [], regions: [] },
      breachedCityMarkers: [],
      herdRoutes: { routes: [] },
      airDefenseProviders: [],
      borderTension: EMPTY_BORDER_TENSION_PRESENTATION,
      supplyOverlay: includeSupplyOverlay ? { tiles: [], sources: [] } : null,
      assetDemand: { civColors: {}, items: [] },
      playerView,
    };
    cache?.entries.set(scopeKey, {
      stateRef: state,
      viewerId,
      revisionKey: playerProjection.revisionKey,
      includeSupplyOverlay,
      selectedPirateFactionId,
      tiles: emptyView.tiles,
      view: emptyView,
    });
    return emptyView;
  }

  const viewerTechs = new Set<string>(playerView.viewer?.completedTechs ?? []);
  const villageKeys = new Set(
    Object.values(state.tribalVillages).map(v => `${v.position.q},${v.position.r}`),
  );
  const lairGlyphs = new Map<string, string>();
  if (state.beasts) {
    for (const lair of Object.values(state.beasts.lairs)) {
      lairGlyphs.set(
        `${lair.position.q},${lair.position.r}`,
        lair.status === 'slain' || lair.status === 'claimed' ? '🏆' : '🐾',
      );
    }
  }

  const cities = projectRenderCities(state, viewerId);
  const projectedCityKeys = new Set<string>();
  for (const city of cities) {
    if (city.projection.renderMode === 'landmark-only') continue;
    projectedCityKeys.add(hexKey(city.projection.position));
  }

  // Incremental tile projection: reuse unchanged RenderTileView entries when PlayerView reused tiles!
  const dirtySet = new Set(playerProjection.dirtyTileKeys);
  const allCivTechsUnchanged = Boolean(
    previous
    && Object.keys(state.civilizations).every(
      civId => previous.stateRef.civilizations[civId]?.techState.completed === state.civilizations[civId]?.techState.completed,
    ),
  );
  const canReusePrevTiles = Boolean(
    previous
    && previous.viewerId === viewerId
    && previous.view.campaignKey === campaignKey
    && previous.view.turn === state.turn
    && allCivTechsUnchanged
    && previous.stateRef.tribalVillages === state.tribalVillages
    && previous.stateRef.beasts === state.beasts
    && previous.stateRef.cities === state.cities,
  );
  if (canReusePrevTiles && previous && previous.stateRef.map.tiles !== state.map.tiles) {
    const prevMapTiles = previous.stateRef.map.tiles;
    for (const [key, rawTile] of Object.entries(state.map.tiles)) {
      if (prevMapTiles[key] !== rawTile) {
        dirtySet.add(key);
      }
    }
  }
  if (canReusePrevTiles && previous && dirtySet.size > 0) {
    // Any tile carrying a freightPassage whose approach tile changed visibility/data must also be re-evaluated.
    for (const [key, rawTile] of Object.entries(state.map.tiles)) {
      if (!rawTile.freightPassage || dirtySet.has(key)) continue;
      if (rawTile.freightPassage.approaches.some(approach => dirtySet.has(hexKey(approach)))) {
        dirtySet.add(key);
      }
    }
  }

  let tiles: Readonly<Record<string, RenderTileView>>;
  let tileDrawOrder: readonly string[];
  let reusedRenderTiles = 0;
  let rebuiltRenderTiles = 0;

  if (
    canReusePrevTiles
    && previous
    && previous.stateRef.map.tiles === state.map.tiles
    && playerProjection.reusedView
    && dirtySet.size === 0
  ) {
    tiles = previous.tiles;
    tileDrawOrder = previous.view.tileDrawOrder;
    reusedRenderTiles = tileDrawOrder.length;
  } else {
    const nextTiles: Record<string, RenderTileView> = {};
    const nextDrawOrder: string[] = [];
    for (const key of Object.keys(state.map.tiles)) {
      const playerTile = playerView.tiles[key];
      if (!playerTile) continue;
      nextDrawOrder.push(key);
      const prevTile = canReusePrevTiles && !dirtySet.has(key) ? previous?.tiles[key] : undefined;
      if (prevTile) {
        nextTiles[key] = prevTile;
        reusedRenderTiles++;
      } else {
        nextTiles[key] = buildProjectedTile(
          state,
          viewerId,
          viewerVisibility,
          viewerTechs,
          villageKeys,
          lairGlyphs,
          projectedCityKeys,
          playerTile,
          key,
        );
        rebuiltRenderTiles++;
      }
    }
    tiles = nextTiles;
    tileDrawOrder = nextDrawOrder;
  }

  // Build authorized owner color & faction lookups strictly from known civs, known minor civs, and visible entities.
  const knownMajorCivColors: Record<string, string> = {};
  const colorLookup: Record<string, string> = { barbarian: '#8b4513' };
  const factionLookup: Record<string, string> = {};
  for (const known of Object.values(playerView.knownCivs)) {
    knownMajorCivColors[known.id] = known.color;
    colorLookup[known.id] = known.color;
    factionLookup[known.id] = civTypeToFaction(known.civType);
  }
  for (const mc of Object.values(playerView.knownMinorCivs)) {
    colorLookup[mc.id] = mc.color;
  }
  // Ensure any visible minor civ territory / visible unit owner also has its color in colorLookup without leaking unseen civs.
  for (const city of cities) {
    if (!colorLookup[city.projection.owner]) {
      colorLookup[city.projection.owner] = city.ownerColor;
    }
    const ownerCiv = state.civilizations[city.projection.owner];
    if (ownerCiv && !factionLookup[city.projection.owner]) {
      factionLookup[city.projection.owner] = civTypeToFaction(ownerCiv.civType);
    }
  }

  const units = projectRenderUnits(state, viewerId, colorLookup);
  for (const unit of Object.values(units)) {
    if (!colorLookup[unit.owner]) colorLookup[unit.owner] = unit.color;
    if (!factionLookup[unit.owner]) factionLookup[unit.owner] = unit.faction;
    if (state.civilizations[unit.owner] && !knownMajorCivColors[unit.owner]) {
      knownMajorCivColors[unit.owner] = unit.color;
    }
  }

  const freightCourse = getFreightCourseForViewer(state, viewerId);
  const tradeRoutes = projectTradeRoutes(state, viewerId, viewerVisibility, freightCourse?.routeId);
  const rivers = projectChartedRivers(state, tiles);
  const minorCivTerritories = projectMinorCivTerritories(state, viewerId, viewerVisibility);
  const pirateHeadquarters = projectPirateHeadquarters(state, viewerId, selectedPirateFactionId);
  const breachedCityMarkers = projectBreachedCityMarkers(state, viewerId);
  const herdRoutes = getHerdRoutePresentationForViewer(state, viewerId);
  const airDefenseProviders = getKnownAirDefenseProviders(state, viewerId);
  const borderTension = getBorderTensionPresentationForViewer(state, viewerId);
  const supplyOverlay = includeSupplyOverlay
    ? getSupplyOverlayPresentationForViewer(state, viewerId)
    : null;
  const assetDemand = buildRenderAssetDemand(knownMajorCivColors, units, cities, viewerId);

  const renderView: MapRenderView = {
    kind: 'map',
    viewerId,
    viewerExists: true,
    gameId: state.gameId,
    campaignKey,
    turn: state.turn,
    revisionKey: playerProjection.revisionKey,
    revisionNumber: playerProjection.revisionNumber,
    dirtyTileKeys: [...dirtySet],
    reusedPlayerView: playerProjection.reusedView && rebuiltRenderTiles === 0,
    reusedTileCount: canReusePrevTiles ? reusedRenderTiles : playerProjection.reusedTileCount,
    rebuiltTileCount: canReusePrevTiles ? rebuiltRenderTiles : playerProjection.rebuiltTileCount,
    map: mapMeta,
    tiles,
    tileDrawOrder,
    rivers,
    minorCivTerritories,
    colorLookup,
    factionLookup,
    units,
    cities,
    tradeRoutes,
    freightCourse,
    pirateHeadquarters,
    breachedCityMarkers,
    herdRoutes,
    airDefenseProviders,
    borderTension,
    supplyOverlay,
    assetDemand,
    playerView,
  };

  cache?.entries.set(scopeKey, {
    stateRef: state,
    viewerId,
    revisionKey: playerProjection.revisionKey,
    includeSupplyOverlay,
    selectedPirateFactionId,
    tiles,
    view: renderView,
  });

  return renderView;
}

const OPEN_LAND_TRANSITIONS: Partial<Record<TerrainType, TerrainTransitionKind>> = {
  forest: 'canopy',
  jungle: 'canopy',
  swamp: 'marsh',
};
const LAND_TRANSITIONS: Partial<Record<TerrainType, Partial<Record<TerrainType, TerrainTransitionKind>>>> = {
  grassland: OPEN_LAND_TRANSITIONS,
  plains: OPEN_LAND_TRANSITIONS,
  hills: { mountain: 'foothills', volcanic: 'volcanic-foothills' },
  tundra: { snow: 'snowline' },
};

function coastTransition(neighbor: TerrainType): TerrainTransitionKind | undefined {
  if (neighbor === 'coast' || neighbor === 'ocean') return undefined;
  return neighbor === 'swamp' ? 'marsh' : 'shore';
}

/** Computes terrain transition edges purely from projected `RenderTileView` records (zero raw GameMap/VisibilityMap). */
export function resolveTerrainTransitionsFromRenderTiles(
  map: RenderMapMeta,
  tiles: Readonly<Record<string, RenderTileView>>,
  tile: Pick<RenderTileView, 'coord' | 'terrain' | 'presentationKind'>,
): TerrainTransitionEdge[] {
  if (tile.presentationKind !== 'live' && tile.presentationKind !== 'last-seen') return [];
  const coast = tile.terrain === 'coast';
  const transitions = LAND_TRANSITIONS[tile.terrain];
  if (!coast && !transitions) return [];
  const edges: TerrainTransitionEdge[] = [];
  for (const { direction, neighbor } of mapNeighborEdges(map, tile.coord)) {
    const neighborTile = tiles[hexKey(neighbor)];
    if (!neighborTile) continue;
    if (neighborTile.presentationKind !== 'live' && neighborTile.presentationKind !== 'last-seen') continue;
    const kind = coast ? coastTransition(neighborTile.terrain) : transitions?.[neighborTile.terrain];
    if (kind) edges.push({ corner: (6 - direction) % 6, kind });
  }
  return edges;
}
