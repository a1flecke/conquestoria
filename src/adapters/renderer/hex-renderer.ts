import { requireIndex } from '@/kernel/record-entry';
import type { GameMap, HexTile, TerrainType } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import type { VisibilityMap } from '@/domain/visibility';
import { hexToPixel, mapHexesInRange, mapNeighbors, HEX_CORNERS_POINTY, hexKey } from '@/kernel/hex-utils';
import { Camera } from '@/application/view-models/camera';
import type { PaintBounds } from './paint-clock';
import { getHorizontalWrapRenderCoords, nearestWrappedCoord, visibleTilesInTerrainDrawOrder, type VisibleMapTile } from './wrap-rendering';
import { shouldRenderOwnedTileBorder, shouldRenderOwnedTileBorderForPresentation } from './render-visibility';
import {
  getChartedFreightPassage, resolveTilePresentationForViewer, terrainTransitionEdges,
  type TerrainTransitionEdge, type TerrainTransitionKind, type TilePresentationKind,
} from '@/application/view-models/tile-presentation';
import { drawNaturalWonderLandmark } from './wonders/natural-wonder-renderer';
import { RESOURCE_ICONS, RESOURCE_TECH } from '@/domain/resources';
import { LOD_SPRITE_ZOOM_THRESHOLD } from '@/adapters/renderer/sprites/sprite-system';
import { getOutpostMarkerImage } from './improvements/resource-outpost-marker';
import { getRailSegmentImage } from './improvements/rail-segment-loader';
import { getTerrainTileImage } from './terrain/terrain-tile-loader';
import { getTerrainAtlasTile, terrainAtlasVariant, usesLegacyTerrainArtwork, type TerrainAtlasTier } from './terrain/terrain-atlas';
import { drawCrossingEdges, riverLinework } from './terrain/river-crossings';
import { drawCoastalShelf } from './terrain/coastal-shelf';
import type { CoastalEdgeCache } from './terrain/coastal-edge-cache';
import { drawImprovementTreatment } from './improvements/improvement-treatment';
import type { FortMarkerTier } from './improvements/fort-marker';
import { drawFreightPassage } from './freight-passage-renderer';

// Compatibility catalog for inspection/UI consumers. Strategic-map improvements
// render as terrain treatments rather than these glyphs.
export const IMPROVEMENT_ICONS: Record<string, string> = {
  farm: '🌾',
  mine: '⛏️',
  lumber_camp: '🪵',
  watermill: '💧',
  plantation: '🌿',
  pasture: '🐂',
  camp: '⛺',
  quarry: '⚒️',
  oil_well: '🛢️',
  fort: '🏰',
  resource_outpost: '🚩',  // emoji fallback; SVG drawn via getOutpostMarkerImage when loaded
};

// --- Terrain labels ---

const TERRAIN_LABELS: Record<TerrainType, string> = {
  grassland: 'Grass',
  plains: 'Plains',
  desert: 'Desert',
  tundra: 'Tundra',
  snow: 'Snow',
  forest: 'Forest',
  hills: 'Hills',
  mountain: 'Mtn',
  ocean: 'Ocean',
  coast: 'Coast',
  jungle: 'Jungle',
  swamp: 'Swamp',
  volcanic: 'Volc',
};

const TERRAIN_LABEL_MIN_ZOOM = 0.9;
const FREIGHT_PASSAGE_LABEL_MIN_ZOOM = 0.5;
const DARK_TERRAIN_LABEL_BACKGROUNDS: ReadonlySet<TerrainType> = new Set([
  'forest', 'jungle', 'ocean', 'swamp', 'volcanic',
]);

export function getTerrainLabel(terrain: TerrainType): string {
  return TERRAIN_LABELS[terrain];
}

export function shouldShowTerrainLabel(zoom: number): boolean {
  return zoom >= TERRAIN_LABEL_MIN_ZOOM;
}

/** A Citadel is determined by its owner's completed technology, not the viewer's. */
export function getFortMarkerTierForPresentation(
  tile: HexTile,
  presentationKind: TilePresentationKind,
  completedTechsByCiv: Readonly<Record<string, readonly string[]>>,
): FortMarkerTier {
  if (presentationKind !== 'live') return 'fort';
  return completedTechsByCiv[tile.owner ?? '']?.includes('fortification-engineering') ? 'citadel' : 'fort';
}

const TERRAIN_COLORS: Record<string, string> = {
  grassland: '#5b8c3e',
  plains: '#c4a94d',
  desert: '#e0c872',
  tundra: '#a0b8a0',
  snow: '#e8e8f0',
  forest: '#3d6b3d',
  hills: '#8b7355',
  mountain: '#6b6b7b',
  ocean: '#2a5f8f',
  coast: '#4a8faf',
  jungle: '#2d5a2d',
  swamp: '#4a6b4a',
  volcanic: '#5a3a3a',
};

function drawTileAtScreen(
  ctx: CanvasRenderingContext2D,
  screen: { x: number; y: number },
  scaledSize: number,
  tile: HexTile,
  isVillage: boolean,
  currentPlayer: string | undefined,
  viewerVisibility: VisibilityMap | undefined,
  showTerrainLabel: boolean,
  presentationKind: TilePresentationKind,
  nowMs: number,
  reducedMotion: boolean,
  lowZoom: boolean,
  viewerTechs: ReadonlySet<string> = new Set(),
  completedTechsByCiv: Readonly<Record<string, readonly string[]>> = {},
  lairGlyph?: string,
  currentTurn?: number,
  terrainTier?: TerrainAtlasTier,
  terrainMap?: GameMap,
  shore?: readonly TerrainTransitionEdge[],
): void {
  drawHex(ctx, screen.x, screen.y, scaledSize, tile, isVillage, currentPlayer, viewerVisibility, presentationKind, nowMs, reducedMotion, lowZoom, viewerTechs, completedTechsByCiv, lairGlyph, currentTurn, terrainTier, terrainMap, shore);
  if (showTerrainLabel) {
    const label = getTerrainLabel(tile.terrain);
    const darkTerrain = DARK_TERRAIN_LABEL_BACKGROUNDS.has(tile.terrain);
    ctx.fillStyle = terrainTier && darkTerrain ? 'rgba(255, 249, 226, 0.88)' : 'rgba(0, 0, 0, 0.66)';
    ctx.font = `${Math.round(scaledSize * 0.22)}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(label, screen.x, screen.y + scaledSize * 0.45);
  }
}

// #1439 phase 6: the conservative screen-space box a terrain tile's drawing can occupy.
// A pointy-top hex is ±√3/2·size wide and ±1·size tall, but a tile also draws a border stroke,
// improvement treatments, a resource marker, a fort/outpost marker and a terrain label that reach
// past the hexagon, so the box adds a margin. Overdrawing a kept tile is free (the ambient clip
// discards it); underdrawing a skipped one would leave stale pixels, so the margin is generous --
// it exceeds any tile's real overdraw by ~0.9·size, far more than the 1px the clip expands a
// region by (see RenderLoop.renderAmbientRegion), so a culled tile's pixels are always outside
// the clip.
const AMBIENT_CULL_MARGIN = 0.75;
const AMBIENT_CULL_HALF_WIDTH = Math.sqrt(3) / 2 + AMBIENT_CULL_MARGIN;
const AMBIENT_CULL_HALF_HEIGHT = 1 + AMBIENT_CULL_MARGIN;

/**
 * True when a tile's conservative screen-space footprint can intersect any ambient repaint region.
 * Coordinates are CSS pixels, matching `PaintBounds` and `Camera.worldToScreen`, so DPR never
 * enters the test. A tile whose centre sits inside a region always qualifies -- the region is
 * centred on the tile that produced it -- which is what keeps an animated wonder's own tile drawn
 * (and its paint-clock mark alive) while the rest of the map is culled.
 */
function tileIntersectsAmbientRegions(
  screen: { x: number; y: number },
  scaledSize: number,
  regions: readonly PaintBounds[],
): boolean {
  const halfWidth = scaledSize * AMBIENT_CULL_HALF_WIDTH;
  const halfHeight = scaledSize * AMBIENT_CULL_HALF_HEIGHT;
  const x0 = screen.x - halfWidth;
  const x1 = screen.x + halfWidth;
  const y0 = screen.y - halfHeight;
  const y1 = screen.y + halfHeight;
  for (const region of regions) {
    if (x0 <= region.x1 && x1 >= region.x0 && y0 <= region.y1 && y1 >= region.y0) return true;
  }
  return false;
}

// #1439 phase 7: the conservative screen-space reach of a drawn road/rail segment beyond its
// centre-line. A road stroke is 3·zoom wide and a rail sprite 8·zoom, both with round caps; the
// constant margin covers antialiasing and the ambient clip's 1px outward expansion (see
// RenderLoop.renderAmbientRegion), so a segment this test rejects can never leave a pixel inside the
// clip. Using the wider rail width for both keeps the cull independent of rail tech and of whether
// the rail image has loaded.
const ROAD_AMBIENT_HALF_WIDTH_FACTOR = 4;
const LINE_AMBIENT_MARGIN = 2;

/** Half the widest stroke a road/rail segment can draw, plus the antialias/clip margin (CSS px). */
export function roadAmbientHalfWidth(zoom: number): number {
  return ROAD_AMBIENT_HALF_WIDTH_FACTOR * zoom + LINE_AMBIENT_MARGIN;
}

/**
 * True when the conservative screen-space footprint of a drawn segment can intersect any ambient
 * repaint region. The footprint is the segment's axis-aligned box widened by `halfWidth`, which
 * contains the stroke (or the rotated rail sprite) and its caps; a segment that crosses a region
 * with both endpoints outside it still qualifies, because the box spans the whole segment. The test
 * is deliberately endpoint-independent -- filtering by endpoints alone would drop a crossing segment
 * and leave stale pixels. Coordinates are CSS pixels, matching `PaintBounds` and
 * `Camera.worldToScreen`, so DPR never enters the test.
 */
export function segmentIntersectsAmbientRegions(
  fromScreen: { x: number; y: number },
  toScreen: { x: number; y: number },
  halfWidth: number,
  regions: readonly PaintBounds[],
): boolean {
  const x0 = Math.min(fromScreen.x, toScreen.x) - halfWidth;
  const x1 = Math.max(fromScreen.x, toScreen.x) + halfWidth;
  const y0 = Math.min(fromScreen.y, toScreen.y) - halfWidth;
  const y1 = Math.max(fromScreen.y, toScreen.y) + halfWidth;
  for (const region of regions) {
    if (x0 <= region.x1 && x1 >= region.x0 && y0 <= region.y1 && y1 >= region.y0) return true;
  }
  return false;
}

/**
 * True when a road/rail segment incident to this tile could reach an ambient region. Used to skip
 * the comparatively expensive presentation resolve for tiles whose whole neighbourhood is far from
 * every region, before `forEachRoadSegment` walks their neighbours. Conservative: it tests every
 * wrapped copy of the tile (a seam-crossing segment can be drawn near a region even though the
 * canonical tile is a map width away) and allows for a full adjacent-hex segment plus the stroke, so
 * a kept tile's segments are never wrongly dropped. A segment is drawn from whichever endpoint tile
 * is visited first, so skipping a far tile only defers the draw to a near neighbour; a seam pair's
 * two wrapped copies qualify together, so the drawn copy matches the full paint's.
 */
export function tileMayTouchAmbientRegions(
  map: GameMap,
  camera: Camera,
  coord: HexCoord,
  regions: readonly PaintBounds[],
): boolean {
  const halfWidth = roadAmbientHalfWidth(camera.zoom);
  // An adjacent hex centre is √3·size away; add the stroke reach so an endpoint just outside the
  // region still keeps the tile.
  const reach = Math.sqrt(3) * camera.hexSize * camera.zoom + halfWidth;
  const pixel = hexToPixel(coord, camera.hexSize);
  const screen = camera.worldToScreen(pixel.x, pixel.y);
  // Cheap row prefilter: a repaint region is a small box, so most tiles share no row with one. Every
  // wrapped copy keeps the same y, so a tile that fails here cannot reach a region through any copy.
  if (!regions.some(region => screen.y + reach >= region.y0 && screen.y - reach <= region.y1)) {
    return false;
  }
  const renderCoords = map.wrapsHorizontally
    ? getHorizontalWrapRenderCoords(coord, map.width, camera)
    : [coord];
  for (const renderCoord of renderCoords) {
    const copyPixel = hexToPixel(renderCoord, camera.hexSize);
    const copyScreen = camera.worldToScreen(copyPixel.x, copyPixel.y);
    for (const region of regions) {
      if (
        copyScreen.x + reach >= region.x0 && copyScreen.x - reach <= region.x1
        && copyScreen.y + reach >= region.y0 && copyScreen.y - reach <= region.y1
      ) return true;
    }
  }
  return false;
}

function roadSegmentMayTouchAmbientRegions(
  camera: Camera,
  from: HexCoord,
  to: HexCoord,
  regions: readonly PaintBounds[],
): boolean {
  const fromPixel = hexToPixel(from, camera.hexSize);
  const toPixel = hexToPixel(to, camera.hexSize);
  return segmentIntersectsAmbientRegions(
    camera.worldToScreen(fromPixel.x, fromPixel.y),
    camera.worldToScreen(toPixel.x, toPixel.y),
    roadAmbientHalfWidth(camera.zoom),
    regions,
  );
}

export function drawHexMap(
  ctx: CanvasRenderingContext2D,
  map: GameMap,
  camera: Camera,
  villagePositions?: Set<string>,
  beastLairGlyphs?: Map<string, string>,
  currentPlayer?: string,
  viewerVisibility?: VisibilityMap,
  viewerTechs: ReadonlySet<string> = new Set(),
  terrainLabelSuppressedCoords?: ReadonlySet<string>,
  currentTurn?: number,
  completedTechsByCiv: Readonly<Record<string, readonly string[]>> = {},
  ambientRegions?: readonly PaintBounds[],
  visibleTiles?: readonly VisibleMapTile[],
  terrainTier?: TerrainAtlasTier,
  coastalEdges?: CoastalEdgeCache,
): void {
  const size = camera.hexSize;
  const zoom = camera.zoom;
  const scaledSize = size * zoom;
  const showTerrainLabels = shouldShowTerrainLabel(zoom);
  const nowMs = typeof performance !== 'undefined' ? performance.now() : 0;
  const reducedMotion = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Ambient-only paints pass the regions the canvas was clipped to; a full paint passes none.
  const cullToAmbientRegions = ambientRegions !== undefined && ambientRegions.length > 0;
  coastalEdges?.setView(map, viewerVisibility);

  const candidates = visibleTiles
    ? visibleTilesInTerrainDrawOrder(map.tiles, visibleTiles)
    : Object.values(map.tiles).map(tile => ({
      key: hexKey(tile.coord),
      copies: map.wrapsHorizontally
        ? getHorizontalWrapRenderCoords(tile.coord, map.width, camera)
        : [tile.coord],
    }));
  for (const { key, copies } of candidates) {
    const tile = map.tiles[key];
    if (!tile) continue;
    const isVillage = villagePositions?.has(key) ?? false;
    const tileKey = `${tile.coord.q},${tile.coord.r}`;
    const rawLairGlyph = beastLairGlyphs?.get(tileKey);

    for (const renderCoord of copies) {
      if (!visibleTiles && !camera.isHexVisible(renderCoord)) continue;

      const pixel = hexToPixel(renderCoord, size);
      const screen = camera.worldToScreen(pixel.x, pixel.y);
      // Skip tiles that cannot touch any ambient region before the (comparatively expensive)
      // presentation resolve, wrap/presentation lookups and drawing each one would otherwise cost.
      if (cullToAmbientRegions && !tileIntersectsAmbientRegions(screen, scaledSize, ambientRegions)) continue;
      const presentation = resolveTilePresentationForViewer(map, viewerVisibility, renderCoord);
      const passage = getChartedFreightPassage(tile, currentPlayer, viewerVisibility);
      const shore = presentation.tile.terrain === 'coast'
        && (presentation.kind === 'live' || presentation.kind === 'last-seen')
        ? coastalEdges?.get(map, viewerVisibility, key, presentation.tile, presentation.kind)
          ?? terrainTransitionEdges(map, viewerVisibility, presentation.tile, presentation.kind)
        : undefined;
      drawTileAtScreen(
        ctx,
        screen,
        scaledSize,
        presentation.tile,
        isVillage && presentation.kind === 'live',
        currentPlayer,
        viewerVisibility,
        showTerrainLabels && !passage && !terrainLabelSuppressedCoords?.has(tileKey),
        presentation.kind,
        nowMs,
        reducedMotion,
        zoom < LOD_SPRITE_ZOOM_THRESHOLD,
        viewerTechs,
        completedTechsByCiv,
        presentation.kind === 'live' ? rawLairGlyph : undefined,
        currentTurn,
        terrainTier,
        map,
        shore,
      );
      if (passage) {
        const edge = (coord: HexCoord) => {
          const adjacent = map.wrapsHorizontally ? nearestWrappedCoord(tile.coord, coord, map.width) : coord;
          return hexToPixel({ q: (adjacent.q - tile.coord.q) / 2, r: (adjacent.r - tile.coord.r) / 2 }, scaledSize);
        };
        drawFreightPassage(ctx, screen, scaledSize, edge(passage.approaches[0]), edge(passage.approaches[1]),
          passage.open, zoom >= FREIGHT_PASSAGE_LABEL_MIN_ZOOM);
      }
    }
  }
}

function isNearHorizontalWrapEdge(coord: HexCoord, mapWidth: number): boolean {
  return coord.q >= mapWidth - 3 || coord.q < 3;
}

function getHorizontalWrapOffsetsForRiver(
  from: HexCoord,
  to: HexCoord,
  mapWidth: number,
): number[] {
  if (!isNearHorizontalWrapEdge(from, mapWidth) && !isNearHorizontalWrapEdge(to, mapWidth)) {
    return [];
  }

  return [mapWidth, -mapWidth];
}

function drawWrapGhostRivers(
  ctx: CanvasRenderingContext2D,
  map: GameMap,
  camera: Camera,
  rivers: GameMap['rivers'],
  viewerVisibility?: VisibilityMap,
): void {
  for (const river of rivers) {
    if (
      !canRenderRiverEndpoint(map, viewerVisibility, river.from)
      && !canRenderRiverEndpoint(map, viewerVisibility, river.to)
    ) {
      continue;
    }
    for (const offset of getHorizontalWrapOffsetsForRiver(river.from, river.to, map.width)) {
      const ghostFrom: HexCoord = { q: river.from.q + offset, r: river.from.r };
      const ghostTo: HexCoord = { q: river.to.q + offset, r: river.to.r };
      if (!camera.isHexVisible(ghostFrom) && !camera.isHexVisible(ghostTo)) continue;
      drawRiverSegment(ctx, camera, ghostFrom, ghostTo);
    }
  }
}

export function drawRivers(
  ctx: CanvasRenderingContext2D,
  map: GameMap,
  camera: Camera,
  viewerVisibility?: VisibilityMap,
): void {
  const linework = riverLinework(map);
  drawLegacyRivers(ctx, map, camera, linework.longRecords, viewerVisibility);
  drawCrossingEdges(ctx, camera, linework, coord => canRenderRiverEndpoint(map, viewerVisibility, coord));
}

function drawLegacyRivers(
  ctx: CanvasRenderingContext2D,
  map: GameMap,
  camera: Camera,
  rivers: GameMap['rivers'],
  viewerVisibility?: VisibilityMap,
): void {
  if (rivers.length === 0) return;
  ctx.strokeStyle = '#4a8faf';
  ctx.lineWidth = 3 * camera.zoom;
  ctx.lineCap = 'round';

  for (const river of rivers) {
    if (
      !canRenderRiverEndpoint(map, viewerVisibility, river.from)
      && !canRenderRiverEndpoint(map, viewerVisibility, river.to)
    ) {
      continue;
    }
    if (!camera.isHexVisible(river.from) && !camera.isHexVisible(river.to)) continue;
    drawRiverSegment(ctx, camera, river.from, river.to);
  }

  if (map.wrapsHorizontally) {
    drawWrapGhostRivers(ctx, map, camera, rivers, viewerVisibility);
  }
}

function canRenderRiverEndpoint(map: GameMap, visibility: VisibilityMap | undefined, coord: HexCoord): boolean {
  const presentation = resolveTilePresentationForViewer(map, visibility, coord);
  return presentation.kind === 'live' || presentation.kind === 'last-seen';
}

// --- Roads (programmatic line, like rivers) and rail (directional sprite once
// both segment endpoints qualify — see `resolveTileHasRail` in road-network.queries.ts) ---

function roadConnects(
  map: GameMap,
  visibility: VisibilityMap | undefined,
  cityTileKeys: ReadonlySet<string>,
  coord: HexCoord,
): boolean {
  const presentation = resolveTilePresentationForViewer(map, visibility, coord);
  if (presentation.kind !== 'live' && presentation.kind !== 'last-seen') return false;
  return Boolean(presentation.tile.hasRoad) || cityTileKeys.has(hexKey(coord));
}

function endpointHasRail(
  map: GameMap,
  visibility: VisibilityMap | undefined,
  completedTechsByCiv: Readonly<Record<string, readonly string[]>>,
  coord: HexCoord,
): boolean {
  return resolveTilePresentationForViewer(map, visibility, coord, completedTechsByCiv).hasRail;
}

function drawRoadSegment(
  ctx: CanvasRenderingContext2D,
  camera: Camera,
  from: HexCoord,
  to: HexCoord,
): void {
  const fromPixel = hexToPixel(from, camera.hexSize);
  const toPixel = hexToPixel(to, camera.hexSize);
  const fromScreen = camera.worldToScreen(fromPixel.x, fromPixel.y);
  const toScreen = camera.worldToScreen(toPixel.x, toPixel.y);
  ctx.beginPath();
  ctx.moveTo(fromScreen.x, fromScreen.y);
  ctx.lineTo(toScreen.x, toScreen.y);
  ctx.stroke();
}

function drawRailSegment(
  ctx: CanvasRenderingContext2D,
  camera: Camera,
  from: HexCoord,
  to: HexCoord,
): boolean {
  const railImg = getRailSegmentImage();
  if (!railImg) return false;

  const fromPixel = hexToPixel(from, camera.hexSize);
  const toPixel = hexToPixel(to, camera.hexSize);
  const fromScreen = camera.worldToScreen(fromPixel.x, fromPixel.y);
  const toScreen = camera.worldToScreen(toPixel.x, toPixel.y);
  const dx = toScreen.x - fromScreen.x;
  const dy = toScreen.y - fromScreen.y;
  const length = Math.sqrt(dx * dx + dy * dy);
  if (length === 0) return false;

  const midX = (fromScreen.x + toScreen.x) / 2;
  const midY = (fromScreen.y + toScreen.y) / 2;
  const angle = Math.atan2(dy, dx);
  const width = 8 * camera.zoom;

  ctx.save();
  ctx.translate(midX, midY);
  ctx.rotate(angle);
  ctx.drawImage(railImg, -length / 2, -width / 2, length, width);
  ctx.restore();
  return true;
}

function forEachRoadSegment(
  map: GameMap,
  visibility: VisibilityMap | undefined,
  cityTileKeys: ReadonlySet<string>,
  onSegment: (from: HexCoord, to: HexCoord) => void,
  tileMayTouchRegion?: (coord: HexCoord) => boolean,
  candidates?: readonly VisibleMapTile[],
): void {
  const seenPairs = new Set<string>();
  const tiles = candidates ? visibleTilesInTerrainDrawOrder(map.tiles, candidates) : Object.values(map.tiles);
  for (const { coord } of tiles) {
    // Cheap geometry prefilter: skip a tile whose whole neighbourhood cannot reach the ambient
    // region, before the presentation resolve `roadConnects` performs for it. A segment is drawn
    // from whichever endpoint tile is visited first, so skipping a far tile only defers the draw to
    // a near neighbour; a seam pair's wrapped copies qualify together, so the drawn copy is the same
    // one a full paint would draw.
    if (candidates && !map.tiles[hexKey(coord)]) continue;
    if (tileMayTouchRegion && !tileMayTouchRegion(coord)) continue;
    if (!roadConnects(map, visibility, cityTileKeys, coord)) continue;
    const neighbors = mapNeighbors(map, coord);
    for (const neighbor of neighbors) {
      if (!roadConnects(map, visibility, cityTileKeys, neighbor)) continue;
      const pairKey = [hexKey(coord), hexKey(neighbor)].sort().join('|');
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      onSegment(coord, neighbor);
    }
  }
}

/** The per-tile ambient prefilter for a road pass, or undefined for a full paint. */
function roadTileAmbientCull(
  map: GameMap,
  camera: Camera,
  ambientRegions: readonly PaintBounds[] | undefined,
): ((coord: HexCoord) => boolean) | undefined {
  if (ambientRegions === undefined || ambientRegions.length === 0) return undefined;
  return (coord) => tileMayTouchAmbientRegions(map, camera, coord, ambientRegions);
}

function drawRoadOrRailSegment(
  ctx: CanvasRenderingContext2D,
  map: GameMap,
  camera: Camera,
  visibility: VisibilityMap | undefined,
  completedTechsByCiv: Readonly<Record<string, readonly string[]>>,
  from: HexCoord,
  to: HexCoord,
): void {
  const isRail = endpointHasRail(map, visibility, completedTechsByCiv, from)
    && endpointHasRail(map, visibility, completedTechsByCiv, to);
  // Seam-crossing pairs arrive with canonical coords (getWrappedHexNeighbors
  // canonicalizes); draw to the nearest wrap copy of `to` so the segment is a
  // short step, not a line spanning the whole map. Eligibility lookups above
  // stay canonical-safe either way (tile presentation re-wraps internally).
  const renderTo = map.wrapsHorizontally ? nearestWrappedCoord(from, to, map.width) : to;
  if (isRail && drawRailSegment(ctx, camera, from, renderTo)) return;
  drawRoadSegment(ctx, camera, from, renderTo);
}

export function drawRoads(
  ctx: CanvasRenderingContext2D,
  map: GameMap,
  camera: Camera,
  cityTileKeys: ReadonlySet<string>,
  viewerVisibility?: VisibilityMap,
  completedTechsByCiv: Readonly<Record<string, readonly string[]>> = {},
  ambientRegions?: readonly PaintBounds[],
  candidates?: readonly VisibleMapTile[],
): void {
  ctx.strokeStyle = '#8a6a3a';
  ctx.lineWidth = 3 * camera.zoom;
  ctx.lineCap = 'round';

  const tileMayTouchRegion = roadTileAmbientCull(map, camera, ambientRegions);
  const ghosts: Array<{ from: HexCoord; to: HexCoord }> = [];
  forEachRoadSegment(map, viewerVisibility, cityTileKeys, (from, to) => {
    if (camera.isHexVisible(from) || camera.isHexVisible(to)) {
      drawRoadOrRailSegment(ctx, map, camera, viewerVisibility, completedTechsByCiv, from, to);
    }
    if (!map.wrapsHorizontally) return;

    for (const offset of getHorizontalWrapOffsetsForRiver(from, to, map.width)) {
      const ghostFrom: HexCoord = { q: from.q + offset, r: from.r };
      const ghostTo: HexCoord = { q: to.q + offset, r: to.r };
      if (!camera.isHexVisible(ghostFrom) && !camera.isHexVisible(ghostTo)) continue;
      // Each ghost copy is drawn independently (no shared pair), so a per-segment region test is
      // exact: a ghost whose drawn step cannot touch a region is skipped rather than drawn and
      // clipped.
      if (tileMayTouchRegion) {
        const renderTo = nearestWrappedCoord(ghostFrom, ghostTo, map.width);
        if (!roadSegmentMayTouchAmbientRegions(camera, ghostFrom, renderTo, ambientRegions!)) continue;
      }
      ghosts.push({ from: ghostFrom, to: ghostTo });
    }
  }, tileMayTouchRegion, candidates);
  for (const { from, to } of ghosts) {
    drawRoadOrRailSegment(ctx, map, camera, viewerVisibility, completedTechsByCiv, from, to);
  }
}

function drawRiverSegment(
  ctx: CanvasRenderingContext2D,
  camera: Camera,
  from: HexCoord,
  to: HexCoord,
): void {
  const fromPixel = hexToPixel(from, camera.hexSize);
  const toPixel = hexToPixel(to, camera.hexSize);
  const fromScreen = camera.worldToScreen(fromPixel.x, fromPixel.y);
  const toScreen = camera.worldToScreen(toPixel.x, toPixel.y);

  const midX = (fromScreen.x + toScreen.x) / 2;
  const midY = (fromScreen.y + toScreen.y) / 2;
  const dx = toScreen.x - fromScreen.x;
  const dy = toScreen.y - fromScreen.y;
  const len = Math.sqrt(dx * dx + dy * dy);
  if (len === 0) return;

  const perpX = (-dy / len) * camera.hexSize * camera.zoom * 0.3;
  const perpY = (dx / len) * camera.hexSize * camera.zoom * 0.3;

  ctx.beginPath();
  ctx.moveTo(midX - perpX, midY - perpY);
  ctx.lineTo(midX + perpX, midY + perpY);
  ctx.stroke();
}


const TERRAIN_EDGE_STYLES: Record<Exclude<TerrainTransitionKind, 'shore'>, { color: string; feather?: boolean }> = {
  canopy: { color: 'rgba(40, 74, 46, 0.24)' },
  foothills: { color: 'rgba(98, 98, 103, 0.28)' },
  snowline: { color: 'rgba(224, 237, 234, 0.72)', feather: true },
  marsh: { color: 'rgba(113, 115, 69, 0.72)', feather: true },
  'volcanic-foothills': { color: 'rgba(71, 53, 46, 0.68)', feather: true },
};

function drawTerrainTransitions(
  ctx: CanvasRenderingContext2D,
  edges: readonly TerrainTransitionEdge[],
  cx: number,
  cy: number,
  size: number,
): void {
  for (const { corner, kind } of edges) {
    if (kind === 'shore') continue;
    const a = requireIndex(HEX_CORNERS_POINTY, corner);
    const b = requireIndex(HEX_CORNERS_POINTY, (corner + 1) % 6);
    const style = TERRAIN_EDGE_STYLES[kind];
    const innerInset = 0.24;
    const innerReach = style.feather ? 0.54 : 0.62;
    const path = new Path2D();
    path.moveTo(cx + a.dx * size, cy + a.dy * size);
    path.lineTo(cx + b.dx * size, cy + b.dy * size);
    path.lineTo(cx + (a.dx * innerInset + b.dx * innerReach) * size, cy + (a.dy * innerInset + b.dy * innerReach) * size);
    path.lineTo(cx + (a.dx * innerReach + b.dx * innerInset) * size, cy + (a.dy * innerReach + b.dy * innerInset) * size);
    path.closePath();
    if (style.feather) {
      const x = (a.dx + b.dx) * size / 2;
      const y = (a.dy + b.dy) * size / 2;
      const inner = innerInset + innerReach;
      const gradient = ctx.createLinearGradient(cx + x, cy + y, cx + x * inner, cy + y * inner);
      gradient.addColorStop(0, style.color);
      gradient.addColorStop(1, 'transparent');
      ctx.fillStyle = gradient;
    } else {
      ctx.fillStyle = style.color;
    }
    ctx.fill(path);
  }
}

function drawHex(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  tile: HexTile,
  isVillage: boolean = false,
  currentPlayer?: string,
  viewerVisibility?: VisibilityMap,
  presentationKind: TilePresentationKind = 'live',
  nowMs: number = 0,
  reducedMotion: boolean = false,
  lowZoom: boolean = false,
  viewerTechs: ReadonlySet<string> = new Set(),
  completedTechsByCiv: Readonly<Record<string, readonly string[]>> = {},
  lairGlyph?: string,
  currentTurn?: number,
  terrainTier?: TerrainAtlasTier,
  terrainMap?: GameMap,
  shore?: readonly TerrainTransitionEdge[],
): void {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const corner = requireIndex(HEX_CORNERS_POINTY, i);
    const x = cx + corner.dx * size;
    const y = cy + corner.dy * size;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();

  // Fill with terrain color (always — acts as fallback while tile loads)
  ctx.fillStyle = TERRAIN_COLORS[tile.terrain] ?? '#888';
  ctx.fill();

  // Draw terrain tile image if loaded (replaces flat color within canvas hex clip).
  // Tiles are 128×111 SVG — designed at the 2:√3 bounding-box ratio, so draw at
  // 2*size × √3*size (≈1.732*size). Flat color above fills the tiny hex-tip triangles
  // that the tile doesn't reach at top/bottom. Canvas clip keeps edges clean.
  const charted = presentationKind === 'live' || presentationKind === 'last-seen';
  const raster = terrainTier && charted
    ? getTerrainAtlasTile(tile.terrain, terrainTier, tile.coord.q, tile.coord.r) : undefined;
  if (raster) {
    const { atlas, rect } = raster;
    const halfWidth = Math.sqrt(3) / 2 * size;
    ctx.drawImage(atlas, rect.x, rect.y, rect.width, rect.height, cx - halfWidth, cy - size, halfWidth * 2, size * 2);
    if (terrainMap && rect.height >= 128 && tile.terrain !== 'coast') {
      const edges = terrainTransitionEdges(terrainMap, viewerVisibility, tile, presentationKind);
      drawTerrainTransitions(ctx, edges, cx, cy, size);
    }
  } else if (charted && usesLegacyTerrainArtwork(tile.terrain)) {
    const terrainImg = getTerrainTileImage(tile.terrain, tile.coord.q, tile.coord.r);
    if (terrainImg) {
      ctx.save();
      ctx.clip();
      ctx.drawImage(terrainImg, cx - size, cy - size * 0.866, size * 2, size * 1.732);
      ctx.restore();
    }
  }

  // Shoreline geometry is charted terrain detail, independent of texture readiness and DPR.
  if (shore?.length) {
    drawCoastalShelf(ctx, shore, cx, cy, size, terrainAtlasVariant(tile.coord.q, tile.coord.r));
  }

  // Catastrophe crisis: devastated tile tint. `tile` is already fog-resolved by
  // resolveTilePresentationForViewer (only 'live' presentation carries the real
  // devastatedUntilTurn field), so no extra visibility check is needed here.
  if (tile.devastatedUntilTurn !== undefined && currentTurn !== undefined && tile.devastatedUntilTurn > currentTurn) {
    ctx.fillStyle = 'rgba(40,30,20,0.45)';
    ctx.fill();
  }

  // Border
  ctx.strokeStyle = 'rgba(0,0,0,0.15)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Draw improvement indicator
  if (tile.improvement !== 'none' && tile.improvementTurnsLeft === 0) {
    if (tile.improvement === 'resource_outpost') {
      const outpostImg = getOutpostMarkerImage();
      if (outpostImg) {
        const s = size * 0.6;
        ctx.drawImage(outpostImg, cx - s / 2, cy - s, s, s);
      } else {
        ctx.fillStyle = 'rgba(255,255,255,0.8)';
        ctx.font = `${size * 0.5}px system-ui`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('🚩', cx, cy);
      }
    } else {
      drawImprovementTreatment(ctx, tile.improvement, cx, cy, size, tile.improvement === 'fort'
        ? { tier: getFortMarkerTierForPresentation(tile, presentationKind, completedTechsByCiv) }
        : undefined);
    }
  }

  // Draw construction progress indicator
  if (tile.improvement !== 'none' && tile.improvementTurnsLeft > 0) {
    ctx.globalAlpha = 0.42;
    drawImprovementTreatment(ctx, tile.improvement, cx, cy, size, tile.improvement === 'fort'
      ? { tier: getFortMarkerTierForPresentation(tile, presentationKind, completedTechsByCiv) }
      : undefined);
    ctx.globalAlpha = 1;
    ctx.font = `bold ${size * 0.22}px sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${tile.improvementTurnsLeft}t`, cx, cy + size * 0.3);
  }

  // Draw resource icon (tech-gated).
  // No explicit visibility guard needed: drawHex receives presentation.tile, which
  // already has resource: null for unexplored/unknown-fog tiles (via unknownTile()).
  // Last-seen tiles carry the resource from the snapshot — showing it is correct
  // (the player remembers what they saw). Tech gate still applies.
  // Suppressed on wonder tiles — the wonder landmark visual takes priority and
  // the resource is accessible via the inspection panel tap.
  if (tile.resource && !tile.wonder && viewerTechs.has(RESOURCE_TECH[tile.resource] ?? '')) {
    const icon = RESOURCE_ICONS[tile.resource] ?? '◆';
    // Corner layout when a completed improvement OR a village glyph will occupy the center
    const needsCornerLayout =
      (tile.improvement !== 'none' && tile.improvementTurnsLeft === 0) || isVillage;

    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (needsCornerLayout) {
      // Option B: small icon at top-left corner; other glyph stays centered
      ctx.font = `${size * 0.3}px system-ui`;
      ctx.fillText(icon, cx - size * 0.3, cy - size * 0.3);
    } else {
      // No competing glyph — centered at full icon size
      ctx.font = `${size * 0.5}px system-ui`;
      ctx.fillText(icon, cx, cy);
    }
  }

  // Draw wonder indicator
  if (tile.wonder) {
    drawNaturalWonderLandmark({
      ctx,
      cx,
      cy,
      size,
      wonderId: tile.wonder,
      presentationKind,
      nowMs,
      reducedMotion,
      lowZoom,
    });
  }

  // Draw village indicator
  if (isVillage && !tile.wonder) {
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = `${size * 0.5}px system-ui`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('🏕️', cx, cy);
  }

  // Draw beast lair indicator (shown on explored tiles)
  if (lairGlyph && !tile.wonder && !isVillage) {
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = `${size * 0.5}px system-ui`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(lairGlyph, cx, cy);
  }

  // Draw ownership indicator
  const renderOwnership = viewerVisibility
    ? shouldRenderOwnedTileBorderForPresentation(presentationKind, currentPlayer, tile.owner)
    : shouldRenderOwnedTileBorder(viewerVisibility, currentPlayer, tile.owner ?? undefined, tile.coord);
  if (tile.owner && currentPlayer && renderOwnership) {
    ctx.strokeStyle = tile.owner === currentPlayer ? 'rgba(74,144,217,0.5)' : 'rgba(217,74,74,0.5)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}

export function drawHexHighlight(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
  outlineColor?: string,
  underOutlineColor?: string,
): void {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const corner = requireIndex(HEX_CORNERS_POINTY, i);
    const x = cx + corner.dx * size;
    const y = cy + corner.dy * size;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  if (underOutlineColor) {
    ctx.strokeStyle = underOutlineColor;
    ctx.lineWidth = 4.5;
    ctx.lineJoin = 'round';
    ctx.stroke();
  }
  if (outlineColor) {
    ctx.strokeStyle = outlineColor;
    ctx.lineWidth = underOutlineColor ? 2.5 : 3;
    ctx.lineJoin = 'round';
    ctx.stroke();
  }
}

/** Keyboard map cursor (#1459): high-contrast double outline, no fill so the tile stays readable. */
export function drawKeyboardCursor(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number): void {
  const trace = (): void => {
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const corner = requireIndex(HEX_CORNERS_POINTY, i);
      const x = cx + corner.dx * size * 0.94;
      const y = cy + corner.dy * size * 0.94;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  };
  ctx.save();
  ctx.lineJoin = 'round';
  trace();
  ctx.strokeStyle = '#101018';
  ctx.lineWidth = 7;
  ctx.stroke();
  trace();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 3.5;
  ctx.stroke();
  ctx.restore();
}

export function drawMinorCivTerritory(
  ctx: CanvasRenderingContext2D,
  center: HexCoord,
  color: string,
  camera: Camera,
  mapWidth?: number,
  wrapsHorizontally = false,
  viewerVisibility?: VisibilityMap,
  viewerCivId?: string,
  territoryOwnerId?: string,
  mapHeight?: number,
): void {
  const hexes = mapHexesInRange(
    {
      width: mapWidth ?? Number.MAX_SAFE_INTEGER,
      height: mapHeight ?? Number.MAX_SAFE_INTEGER,
      wrapsHorizontally: Boolean(wrapsHorizontally && mapWidth),
    },
    center,
    2,
  );
  for (const hex of hexes) {
    if (
      territoryOwnerId
      && viewerCivId
      && !shouldRenderOwnedTileBorder(viewerVisibility, viewerCivId, territoryOwnerId, hex)
    ) {
      continue;
    }

    const renderCoords = wrapsHorizontally && mapWidth
      ? getHorizontalWrapRenderCoords(hex, mapWidth, camera)
      : [hex];

    for (const renderCoord of renderCoords) {
      if (!camera.isHexVisible(renderCoord)) continue;
      const pixel = hexToPixel(renderCoord, camera.hexSize);
      const screen = camera.worldToScreen(pixel.x, pixel.y);
      const size = camera.hexSize * camera.zoom;

      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const angle = (Math.PI / 3) * i - Math.PI / 6;
        const x = screen.x + size * Math.cos(angle);
        const y = screen.y + size * Math.sin(angle);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.globalAlpha = 0.3;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }
}
