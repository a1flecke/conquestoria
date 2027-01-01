import { requireIndex } from '@/kernel/record-entry';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, hexToPixel, wrapHexCoord } from '@/kernel/hex-utils';
import type { Camera } from '@/application/view-models/camera';
import type { PaintBounds } from './paint-clock';

/** Screen centers of the hex copies in the camera's visible range. */
export function getHexViewportCopies(
  map: { wrapsHorizontally?: boolean; width: number }, camera: Camera, coord: HexCoord,
): Array<{ x: number; y: number }> {
  const coords = map.wrapsHorizontally ? getHorizontalWrapRenderCoords(coord, map.width, camera) : [coord];
  const copies: Array<{ x: number; y: number }> = [];
  for (const copy of coords) {
    if (!camera.isHexVisible(copy)) continue;
    const pixel = hexToPixel(copy, camera.hexSize);
    copies.push(camera.worldToScreen(pixel.x, pixel.y));
  }
  return copies;
}

/**
 * Pick the render copy of `to` (canonical, or a ±mapWidth ghost) nearest to
 * `from`, so a segment crossing the horizontal wrap seam draws as a short
 * step instead of a line spanning the whole map. Pass mapWidth <= 0 for
 * non-wrapping maps to get `to` unchanged.
 */
export function nearestWrappedCoord(from: HexCoord, to: HexCoord, mapWidth: number): HexCoord {
  if (mapWidth <= 0) return { ...to };
  const directDelta = to.q - from.q;
  const westDelta = to.q - mapWidth - from.q;
  const eastDelta = to.q + mapWidth - from.q;
  const bestDelta = requireIndex([directDelta, westDelta, eastDelta].sort((a, b) => Math.abs(a) - Math.abs(b)), 0);
  return { q: from.q + bestDelta, r: to.r };
}

export function getHorizontalWrapRenderCoords(
  coord: HexCoord,
  mapWidth: number,
  camera: Camera,
): HexCoord[] {
  if (mapWidth <= 0) {
    return [{ ...coord }];
  }

  if (
    !Number.isFinite(camera.x) ||
    !Number.isFinite(camera.width) ||
    !Number.isFinite(camera.zoom) ||
    camera.width <= 0 ||
    camera.zoom <= 0
  ) {
    return [
      { q: coord.q - mapWidth, r: coord.r },
      { ...coord },
      { q: coord.q + mapWidth, r: coord.r },
    ];
  }

  const basePixel = hexToPixel(coord, camera.hexSize);
  const wrappedPixel = hexToPixel({ q: coord.q + mapWidth, r: coord.r }, camera.hexSize);
  const wrapSpan = wrappedPixel.x - basePixel.x;
  if (wrapSpan === 0) {
    return [{ ...coord }];
  }

  const margin = camera.hexSize * 2;
  const visibleWorldLeft = camera.x - margin;
  const visibleWorldRight = camera.x + (camera.width / camera.zoom) + margin;

  const minOffset = Math.floor((visibleWorldLeft - basePixel.x) / wrapSpan);
  const maxOffset = Math.ceil((visibleWorldRight - basePixel.x) / wrapSpan);
  const coords: HexCoord[] = [];

  for (let offset = minOffset; offset <= maxOffset; offset++) {
    coords.push({ q: coord.q + offset * mapWidth, r: coord.r });
  }

  return coords;
}

interface MapDimensions {
  width: number;
  height: number;
  wrapsHorizontally: boolean;
}

type TileIndex = Readonly<Record<string, { coord: HexCoord }>>;

export interface VisibleMapTile {
  coord: HexCoord;
  key: string;
  copies: HexCoord[];
}

/** Enumerate the axial centers whose rendered copies can touch the paint. */
export function collectVisibleMapTiles(
  { width, height, wrapsHorizontally }: MapDimensions,
  camera: Camera,
  regions?: readonly PaintBounds[],
  overscan = 0,
): VisibleMapTile[] {
  const { hexSize, zoom } = camera;
  const margin = 2 * hexSize * zoom + overscan;
  const viewport = { x0: -margin, y0: -margin, x1: camera.width + margin, y1: camera.height + margin };
  const paintBounds = regions?.length
    ? regions.map(region => ({
      x0: Math.max(region.x0 - margin - 2, viewport.x0),
      y0: Math.max(region.y0 - margin - 2, viewport.y0),
      x1: Math.min(region.x1 + margin + 2, viewport.x1),
      y1: Math.min(region.y1 + margin + 2, viewport.y1),
    }))
    : [viewport];
  const qStep = Math.sqrt(3) * hexSize;
  const rStep = 1.5 * hexSize;
  const tiles = new Map<string, VisibleMapTile>();
  const seenCopies = new Set<string>();

  for (const bounds of paintBounds) {
    if (bounds.x0 > bounds.x1 || bounds.y0 > bounds.y1) continue;
    const first = camera.screenToWorld(bounds.x0, bounds.y0);
    const last = camera.screenToWorld(bounds.x1, bounds.y1);
    const firstR = Math.max(0, Math.floor(first.y / rStep));
    const lastR = Math.min(height - 1, Math.ceil(last.y / rStep));
    for (let r = firstR; r <= lastR; r++) {
      const left = Math.floor(first.x / qStep - r / 2);
      const right = Math.ceil(last.x / qStep - r / 2);
      const firstQ = wrapsHorizontally ? left : Math.max(0, left);
      const lastQ = wrapsHorizontally ? right : Math.min(width - 1, right);
      for (let q = firstQ; q <= lastQ; q++) {
        const copy = { q, r };
        if (!overscan && !camera.isHexVisible(copy)) continue;
        // Retain the exact camera visibility rule at the viewport edge. Regions are padded to
        // cover tile overdraw and the ambient canvas clip's outward rounding in CSS pixels.
        if (overscan || regions?.length) {
          const { x, y } = hexToPixel(copy, hexSize);
          const screen = camera.worldToScreen(x, y);
          if (screen.x < bounds.x0 || screen.x > bounds.x1 || screen.y < bounds.y0 || screen.y > bounds.y1) continue;
          if (regions?.length) {
            const copyKey = hexKey(copy);
            if (seenCopies.has(copyKey)) continue;
            seenCopies.add(copyKey);
          }
        }
        const coord = wrapsHorizontally ? wrapHexCoord(copy, width) : copy;
        const key = hexKey(coord);
        const tile = tiles.get(key);
        if (tile) tile.copies.push(copy);
        else tiles.set(key, { coord, key, copies: [copy] });
      }
    }
  }

  // Fog draws canonical rows in order, with a tile's wrap copies from left to right.
  const result = [...tiles.values()].sort((a, b) => a.coord.r - b.coord.r || a.coord.q - b.coord.q);
  for (const tile of result) {
    if (tile.copies.length > 1) tile.copies.sort((a, b) => a.q - b.q);
  }
  return result;
}

const drawOrders = new WeakMap<TileIndex, ReadonlyMap<string, number> | null>();

/** Terrain historically follows saved tile insertion order, including irregular imported maps. */
export function visibleTilesInTerrainDrawOrder(
  tiles: TileIndex,
  visibleTiles: readonly VisibleMapTile[],
): readonly VisibleMapTile[] {
  let order = drawOrders.get(tiles);
  if (order === undefined) {
    let previous: HexCoord | undefined;
    const keys = Object.keys(tiles);
    for (const key of keys) {
      const next = requireIndex(tiles, key).coord;
      if (previous && (next.r < previous.r || (next.r === previous.r && next.q < previous.q))) {
        order = new Map(keys.map((tileKey, index) => [tileKey, index]));
        break;
      }
      previous = next;
    }
    order ??= null;
    drawOrders.set(tiles, order);
  }
  if (!order) return visibleTiles;
  const ranks = order;
  return [...visibleTiles].sort((a, b) => (ranks.get(a.key) ?? Infinity) - (ranks.get(b.key) ?? Infinity));
}
