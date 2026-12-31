import { requireIndex } from '@/kernel/record-entry';
import type { TerrainType } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexToPixel, mapNeighbors, HEX_CORNERS_POINTY, hexKey, wrapHexCoord } from '@/kernel/hex-utils';
import { Camera } from '@/application/view-models/camera';
import { resolveTerrainTransitionsFromRenderTiles } from '@/application/view-models/map-render-view';
import type {
  MapRenderView,
  RenderMapMeta,
  RenderMinorCivTerritoryView,
  RenderTileView,
} from '@/application/view-models/map-render-view.types';
import type { TerrainTransitionEdge, TerrainTransitionKind } from '@/application/view-models/tile-presentation';
import type { PaintBounds } from './paint-clock';
import { getHorizontalWrapRenderCoords, nearestWrappedCoord, visibleTilesInTerrainDrawOrder, type VisibleMapTile } from './wrap-rendering';
import { shouldRenderOwnedTileBorderForPresentation } from './render-visibility';
import { drawNaturalWonderLandmark } from './wonders/natural-wonder-renderer';
import { RESOURCE_ICONS } from '@/domain/resources';
import { LOD_SPRITE_ZOOM_THRESHOLD } from '@/adapters/renderer/sprites/sprite-system';
import { getOutpostMarkerImage } from './improvements/resource-outpost-marker';
import { getRailSegmentImage } from './improvements/rail-segment-loader';
import { getTerrainTileImage } from './terrain/terrain-tile-loader';
import { getTerrainAtlasTile, terrainAtlasVariant, usesLegacyTerrainArtwork, type TerrainAtlasTier, type TerrainVariantSelector } from './terrain/terrain-atlas';
import { drawCrossingEdges, drawRiverEndpoints, riverLinework } from './terrain/river-crossings';
import { drawCoastalShelf } from './terrain/coastal-shelf';
import type { CoastalEdgeCache } from './terrain/coastal-edge-cache';
import { drawImprovementTreatment } from './improvements/improvement-treatment';
import { drawFreightPassage } from './freight-passage-renderer';
import { drawWaterMovementAccent, type FishSchoolFrame } from './terrain/water-movement-accent';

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
  resource_outpost: '🚩',
};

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

const ROAD_AMBIENT_HALF_WIDTH_FACTOR = 4;
const LINE_AMBIENT_MARGIN = 2;

export function roadAmbientHalfWidth(zoom: number): number {
  return ROAD_AMBIENT_HALF_WIDTH_FACTOR * zoom + LINE_AMBIENT_MARGIN;
}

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

export function tileMayTouchAmbientRegions(
  map: RenderMapMeta,
  camera: Camera,
  coord: HexCoord,
  regions: readonly PaintBounds[],
): boolean {
  const halfWidth = roadAmbientHalfWidth(camera.zoom);
  const reach = Math.sqrt(3) * camera.hexSize * camera.zoom + halfWidth;
  const pixel = hexToPixel(coord, camera.hexSize);
  const screen = camera.worldToScreen(pixel.x, pixel.y);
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

/** A pair of rooted tufts briefly bending as the scout moves through the meadow. */
export function drawMeadowGust(
  ctx: CanvasRenderingContext2D, x: number, y: number, size: number, progress: number,
): void {
  ctx.save();
  const alpha = ctx.globalAlpha;
  for (let tuft = 0; tuft < 2; tuft++) {
    const phase = (progress - 0.12 - tuft * 0.23) / 0.56;
    if (phase <= 0 || phase >= 1) continue;
    const bend = Math.sin(Math.PI * phase);
    const rootX = x + (-0.22 + tuft * 0.39) * size;
    const rootY = y + (0.40 + tuft * 0.10) * size;
    ctx.globalAlpha = alpha * bend * 0.82;
    for (let blade = 0; blade < 3; blade++) {
      const base = rootX + (blade - 1) * 0.04 * size;
      const height = (blade === 1 ? 0.23 : 0.16) * size;
      const lean = (bend * 0.12 + (blade - 1) * 0.05) * size;
      const halfWidth = (blade === 1 ? 0.022 : 0.018) * size;
      ctx.fillStyle = blade === 1 ? '#9ca967' : '#53683e';
      ctx.beginPath();
      ctx.moveTo(base - halfWidth, rootY);
      ctx.quadraticCurveTo(base - halfWidth, rootY - height * 0.62, base + lean, rootY - height);
      ctx.quadraticCurveTo(base + halfWidth + lean * 0.35, rootY - height * 0.34, base + halfWidth, rootY);
      ctx.fill();
    }
  }
  ctx.restore();
}

function traceHexPath(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number): void {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const corner = requireIndex(HEX_CORNERS_POINTY, i);
    const x = cx + corner.dx * size;
    const y = cy + corner.dy * size;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function drawUnexploredHexBase(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number): void {
  traceHexPath(ctx, cx, cy, size);
  ctx.fillStyle = TERRAIN_COLORS.grassland ?? '#5b8c3e';
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.15)';
  ctx.lineWidth = 1;
  ctx.stroke();
}

export function drawHexMap(
  ctx: CanvasRenderingContext2D,
  view: Pick<MapRenderView, 'viewerId' | 'revisionKey' | 'dirtyTileKeys' | 'map' | 'tiles' | 'tileDrawOrder'>,
  camera: Camera,
  terrainLabelSuppressedCoords?: ReadonlySet<string>,
  ambientRegions?: readonly PaintBounds[],
  visibleTiles?: readonly VisibleMapTile[],
  terrainTier?: TerrainAtlasTier,
  coastalEdges?: CoastalEdgeCache,
  terrainVariants?: TerrainVariantSelector,
  fish?: FishSchoolFrame,
): void {
  const size = camera.hexSize;
  const zoom = camera.zoom;
  const scaledSize = size * zoom;
  const showTerrainLabels = shouldShowTerrainLabel(zoom);
  const nowMs = typeof performance !== 'undefined' ? performance.now() : 0;
  const reducedMotion = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const cullToAmbientRegions = ambientRegions !== undefined && ambientRegions.length > 0;
  coastalEdges?.setView(view.map, view.revisionKey, view.tiles, view.dirtyTileKeys);

  const candidates = visibleTiles
    ? visibleTilesInTerrainDrawOrder(view.tiles, visibleTiles)
    : view.tileDrawOrder.flatMap(key => {
        const tile = view.tiles[key];
        if (!tile) return [];
        return [{
          coord: tile.coord,
          key,
          copies: view.map.wrapsHorizontally
            ? getHorizontalWrapRenderCoords(tile.coord, view.map.width, camera)
            : [tile.coord],
        }];
      });

  for (const { key, copies } of candidates) {
    const tile = view.tiles[key];
    for (const renderCoord of copies) {
      if (!visibleTiles && !camera.isHexVisible(renderCoord)) continue;
      const pixel = hexToPixel(renderCoord, size);
      const screen = camera.worldToScreen(pixel.x, pixel.y);
      if (cullToAmbientRegions && !tileIntersectsAmbientRegions(screen, scaledSize, ambientRegions)) continue;

      if (!tile || tile.presentationKind === 'unexplored' || tile.presentationKind === 'unknown-fog') {
        drawUnexploredHexBase(ctx, screen.x, screen.y, scaledSize);
        if (tile?.freightPassage) {
          const edge = (coord: HexCoord) => {
            const adjacent = view.map.wrapsHorizontally ? nearestWrappedCoord(tile.coord, coord, view.map.width) : coord;
            return hexToPixel({ q: (adjacent.q - tile.coord.q) / 2, r: (adjacent.r - tile.coord.r) / 2 }, scaledSize);
          };
          drawFreightPassage(
            ctx,
            screen,
            scaledSize,
            edge(tile.freightPassage.approaches[0]),
            edge(tile.freightPassage.approaches[1]),
            tile.freightPassage.open,
            zoom >= FREIGHT_PASSAGE_LABEL_MIN_ZOOM,
          );
        }
        continue;
      }

      const shore = tile.terrain === 'coast'
        ? coastalEdges?.get(view.map, view.tiles, key, tile)
          ?? resolveTerrainTransitionsFromRenderTiles(view.map, view.tiles, tile)
        : undefined;

      drawProjectedTileAtScreen(
        ctx,
        screen,
        scaledSize,
        tile,
        view.viewerId,
        showTerrainLabels && !tile.freightPassage && !terrainLabelSuppressedCoords?.has(key),
        nowMs,
        reducedMotion,
        zoom < LOD_SPRITE_ZOOM_THRESHOLD,
        terrainTier,
        view.map,
        view.tiles,
        shore,
        terrainVariants,
        fish && screen.x === fish.x && screen.y === fish.y && tile.presentationKind === 'live' ? fish : undefined,
      );

      if (tile.freightPassage) {
        const edge = (coord: HexCoord) => {
          const adjacent = view.map.wrapsHorizontally ? nearestWrappedCoord(tile.coord, coord, view.map.width) : coord;
          return hexToPixel({ q: (adjacent.q - tile.coord.q) / 2, r: (adjacent.r - tile.coord.r) / 2 }, scaledSize);
        };
        drawFreightPassage(
          ctx,
          screen,
          scaledSize,
          edge(tile.freightPassage.approaches[0]),
          edge(tile.freightPassage.approaches[1]),
          tile.freightPassage.open,
          zoom >= FREIGHT_PASSAGE_LABEL_MIN_ZOOM,
        );
      }
    }
  }
}

function drawProjectedTileAtScreen(
  ctx: CanvasRenderingContext2D,
  screen: { x: number; y: number },
  scaledSize: number,
  tile: RenderTileView,
  viewerId: string,
  showTerrainLabel: boolean,
  nowMs: number,
  reducedMotion: boolean,
  lowZoom: boolean,
  terrainTier: TerrainAtlasTier | undefined,
  map: RenderMapMeta,
  tiles: Readonly<Record<string, RenderTileView>>,
  shore: readonly TerrainTransitionEdge[] | undefined,
  terrainVariants?: TerrainVariantSelector,
  fish?: FishSchoolFrame,
): void {
  drawProjectedHex(ctx, screen.x, screen.y, scaledSize, tile, viewerId, nowMs, reducedMotion, lowZoom, terrainTier, map, tiles, shore, terrainVariants, fish);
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

function drawProjectedHex(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  tile: RenderTileView,
  viewerId: string,
  nowMs: number,
  reducedMotion: boolean,
  lowZoom: boolean,
  terrainTier: TerrainAtlasTier | undefined,
  map: RenderMapMeta,
  tiles: Readonly<Record<string, RenderTileView>>,
  shore: readonly TerrainTransitionEdge[] | undefined,
  terrainVariants?: TerrainVariantSelector,
  fish?: FishSchoolFrame,
): void {
  traceHexPath(ctx, cx, cy, size);

  ctx.fillStyle = TERRAIN_COLORS[tile.terrain] ?? '#888';
  ctx.fill();

  const charted = tile.presentationKind === 'live' || tile.presentationKind === 'last-seen';
  const raster = terrainTier && charted
    ? getTerrainAtlasTile(tile.terrain, terrainTier, tile.coord.q, tile.coord.r, terrainVariants)
    : undefined;
  if (raster) {
    const { atlas, rect } = raster;
    const halfWidth = Math.sqrt(3) / 2 * size;
    ctx.drawImage(atlas, rect.x, rect.y, rect.width, rect.height, cx - halfWidth, cy - size, halfWidth * 2, size * 2);
    if (rect.height >= 128 && tile.terrain !== 'coast') {
      const edges = resolveTerrainTransitionsFromRenderTiles(map, tiles, tile);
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

  if (shore?.length) {
    drawCoastalShelf(ctx, shore, cx, cy, size, terrainAtlasVariant(tile.coord.q, tile.coord.r));
  }

  if (tile.isDevastated) {
    ctx.fillStyle = 'rgba(40,30,20,0.45)';
    ctx.fill();
  }

  ctx.strokeStyle = 'rgba(0,0,0,0.15)';
  ctx.lineWidth = 1;
  ctx.stroke();

  if (fish) drawWaterMovementAccent(ctx, cx, cy, size, fish.water, fish.progress);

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
      drawImprovementTreatment(
        ctx,
        tile.improvement,
        cx,
        cy,
        size,
        tile.improvement === 'fort' ? { tier: tile.fortTier } : undefined,
      );
    }
  }

  if (tile.improvement !== 'none' && tile.improvementTurnsLeft > 0) {
    ctx.globalAlpha = 0.42;
    drawImprovementTreatment(
      ctx,
      tile.improvement,
      cx,
      cy,
      size,
      tile.improvement === 'fort' ? { tier: tile.fortTier } : undefined,
    );
    ctx.globalAlpha = 1;
    ctx.font = `bold ${size * 0.22}px sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${tile.improvementTurnsLeft}t`, cx, cy + size * 0.3);
  }

  if (tile.resource && !tile.wonder) {
    const icon = RESOURCE_ICONS[tile.resource] ?? '◆';
    const needsCornerLayout =
      (tile.improvement !== 'none' && tile.improvementTurnsLeft === 0) || tile.isVillage;

    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (needsCornerLayout) {
      ctx.font = `${size * 0.3}px system-ui`;
      ctx.fillText(icon, cx - size * 0.3, cy - size * 0.3);
    } else {
      ctx.font = `${size * 0.5}px system-ui`;
      ctx.fillText(icon, cx, cy);
    }
  }

  if (tile.wonder) {
    drawNaturalWonderLandmark({
      ctx,
      cx,
      cy,
      size,
      wonderId: tile.wonder,
      presentationKind: tile.presentationKind,
      nowMs,
      reducedMotion,
      lowZoom,
    });
  }

  if (tile.isVillage && !tile.wonder) {
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = `${size * 0.5}px system-ui`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('🏕️', cx, cy);
  }

  if (tile.lairGlyph && !tile.wonder && !tile.isVillage) {
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = `${size * 0.5}px system-ui`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(tile.lairGlyph, cx, cy);
  }

  if (
    tile.showOwnerBorder
    && tile.owner
    && shouldRenderOwnedTileBorderForPresentation(tile.presentationKind, viewerId, tile.owner)
  ) {
    ctx.strokeStyle = tile.owner === viewerId ? 'rgba(74,144,217,0.5)' : 'rgba(217,74,74,0.5)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}

function isNearHorizontalWrapEdge(coord: HexCoord, mapWidth: number): boolean {
  return coord.q >= mapWidth - 3 || coord.q < 3;
}

function getHorizontalWrapOffsetsForRoad(
  from: HexCoord,
  to: HexCoord,
  mapWidth: number,
): number[] {
  if (!isNearHorizontalWrapEdge(from, mapWidth) && !isNearHorizontalWrapEdge(to, mapWidth)) {
    return [];
  }
  return [mapWidth, -mapWidth];
}

function getChartedRenderTile(
  map: RenderMapMeta,
  tiles: Readonly<Record<string, RenderTileView>>,
  coord: HexCoord,
): RenderTileView | undefined {
  const canonical = map.wrapsHorizontally ? wrapHexCoord(coord, map.width) : coord;
  const tile = tiles[hexKey(canonical)];
  return tile?.presentationKind === 'live' || tile?.presentationKind === 'last-seen'
    ? tile
    : undefined;
}

export function drawRivers(
  ctx: CanvasRenderingContext2D,
  view: Pick<MapRenderView, 'map' | 'tiles' | 'rivers'>,
  camera: Camera,
): void {
  const linework = riverLinework(view.map, view.rivers);
  const chartedTile = (coord: HexCoord) => getChartedRenderTile(view.map, view.tiles, coord);
  drawRiverEndpoints(ctx, camera, linework, chartedTile);
  drawCrossingEdges(ctx, camera, linework, coord => chartedTile(coord) !== undefined);
}

// --- Roads (programmatic line, like rivers) and rail (directional sprite once
// both segment endpoints qualify — see `resolveTileHasRail` in road-network.queries.ts) ---

function roadConnects(tiles: Readonly<Record<string, RenderTileView>>, coord: HexCoord): boolean {
  const tile = tiles[hexKey(coord)];
  if (!tile || (tile.presentationKind !== 'live' && tile.presentationKind !== 'last-seen')) return false;
  return tile.hasRoad || tile.hasProjectedCity;
}

function endpointHasRail(
  map: RenderMapMeta,
  tiles: Readonly<Record<string, RenderTileView>>,
  coord: HexCoord,
): boolean {
  const canonical = map.wrapsHorizontally ? wrapHexCoord(coord, map.width) : coord;
  return Boolean(tiles[hexKey(canonical)]?.hasRail);
}

function drawRoadSegment(ctx: CanvasRenderingContext2D, camera: Camera, from: HexCoord, to: HexCoord): void {
  const fromPixel = hexToPixel(from, camera.hexSize);
  const toPixel = hexToPixel(to, camera.hexSize);
  const fromScreen = camera.worldToScreen(fromPixel.x, fromPixel.y);
  const toScreen = camera.worldToScreen(toPixel.x, toPixel.y);
  ctx.beginPath();
  ctx.moveTo(fromScreen.x, fromScreen.y);
  ctx.lineTo(toScreen.x, toScreen.y);
  ctx.stroke();
}

function drawRailSegment(ctx: CanvasRenderingContext2D, camera: Camera, from: HexCoord, to: HexCoord): boolean {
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
  map: RenderMapMeta,
  tiles: Readonly<Record<string, RenderTileView>>,
  tileDrawOrder: readonly string[],
  onSegment: (from: HexCoord, to: HexCoord) => void,
  tileMayTouchRegion?: (coord: HexCoord) => boolean,
  candidates?: readonly VisibleMapTile[],
): void {
  const seenPairs = new Set<string>();
  const coords = candidates
    ? candidates.map(entry => entry.coord)
    : tileDrawOrder.flatMap(key => {
        const tile = tiles[key];
        return tile ? [tile.coord] : [];
      });

  for (const coord of coords) {
    if (!tiles[hexKey(coord)]) continue;
    if (tileMayTouchRegion && !tileMayTouchRegion(coord)) continue;
    if (!roadConnects(tiles, coord)) continue;
    for (const neighbor of mapNeighbors(map, coord)) {
      if (!roadConnects(tiles, neighbor)) continue;
      const pairKey = [hexKey(coord), hexKey(neighbor)].sort().join('|');
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      onSegment(coord, neighbor);
    }
  }
}

function drawRoadOrRailSegment(
  ctx: CanvasRenderingContext2D,
  map: RenderMapMeta,
  tiles: Readonly<Record<string, RenderTileView>>,
  camera: Camera,
  from: HexCoord,
  to: HexCoord,
): void {
  const isRail = endpointHasRail(map, tiles, from) && endpointHasRail(map, tiles, to);
  const renderTo = map.wrapsHorizontally ? nearestWrappedCoord(from, to, map.width) : to;
  if (isRail && drawRailSegment(ctx, camera, from, renderTo)) return;
  drawRoadSegment(ctx, camera, from, renderTo);
}

export function drawRoads(
  ctx: CanvasRenderingContext2D,
  view: Pick<MapRenderView, 'map' | 'tiles' | 'tileDrawOrder'>,
  camera: Camera,
  ambientRegions?: readonly PaintBounds[],
  candidates?: readonly VisibleMapTile[],
): void {
  ctx.strokeStyle = '#8a6a3a';
  ctx.lineWidth = 3 * camera.zoom;
  ctx.lineCap = 'round';

  const hasAmbientRegions = ambientRegions !== undefined && ambientRegions.length > 0;
  const tileMayTouchRegion = hasAmbientRegions
    ? (coord: HexCoord) => tileMayTouchAmbientRegions(view.map, camera, coord, ambientRegions)
    : undefined;
  const ghosts: Array<{ from: HexCoord; to: HexCoord }> = [];

  forEachRoadSegment(view.map, view.tiles, view.tileDrawOrder, (from, to) => {
    if (camera.isHexVisible(from) || camera.isHexVisible(to)) {
      drawRoadOrRailSegment(ctx, view.map, view.tiles, camera, from, to);
    }
    if (!view.map.wrapsHorizontally) return;

    for (const offset of getHorizontalWrapOffsetsForRoad(from, to, view.map.width)) {
      const ghostFrom: HexCoord = { q: from.q + offset, r: from.r };
      const ghostTo: HexCoord = { q: to.q + offset, r: to.r };
      if (!camera.isHexVisible(ghostFrom) && !camera.isHexVisible(ghostTo)) continue;
      if (hasAmbientRegions) {
        const renderTo = nearestWrappedCoord(ghostFrom, ghostTo, view.map.width);
        if (!roadSegmentMayTouchAmbientRegions(camera, ghostFrom, renderTo, ambientRegions)) continue;
      }
      ghosts.push({ from: ghostFrom, to: ghostTo });
    }
  }, tileMayTouchRegion, candidates);

  for (const { from, to } of ghosts) {
    drawRoadOrRailSegment(ctx, view.map, view.tiles, camera, from, to);
  }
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


export function drawHexHighlight(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
  outlineColor?: string,
  underOutlineColor?: string,
): void {
  traceHexPath(ctx, cx, cy, size);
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

export function drawMinorCivTerritories(
  ctx: CanvasRenderingContext2D,
  territories: readonly RenderMinorCivTerritoryView[],
  map: RenderMapMeta,
  camera: Camera,
): void {
  for (const territory of territories) {
    for (const hex of territory.coords) {
      const renderCoords = map.wrapsHorizontally
        ? getHorizontalWrapRenderCoords(hex, map.width, camera)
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
        ctx.strokeStyle = territory.color;
        ctx.lineWidth = 1;
        ctx.globalAlpha = 0.3;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }
  }
}
