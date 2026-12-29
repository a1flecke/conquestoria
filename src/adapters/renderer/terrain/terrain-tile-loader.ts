import { requireIndex } from '@/kernel/record-entry';
import { loadStaticSvgImage } from '@/adapters/renderer/static-svg-image';
// src/adapters/renderer/terrain/terrain-tile-loader.ts
import type { TerrainType } from '@/domain/world';
import { TERRAIN_TILES } from './terrain-tiles';
import { hasTerrainAtlas } from './terrain-atlas';
import { notifyCanvasAssetReady } from '@/adapters/renderer/canvas-asset-ready';


// Cache: "terrain:variant" -> HTMLImageElement
const cache = new Map<string, HTMLImageElement>();
const pending = new Map<string, Promise<void>>();

function loadTerrainTile(terrain: TerrainType, index: number): Promise<void> {
  const key = `${terrain}:${index}`;
  if (cache.has(key)) return Promise.resolve();
  const existing = pending.get(key);
  if (existing) return existing;
  const load = loadStaticSvgImage(requireIndex(TERRAIN_TILES[terrain], index)).then(image => {
    cache.set(key, image);
    notifyCanvasAssetReady();
  }).finally(() => {
    if (pending.get(key) === load) pending.delete(key);
  });
  pending.set(key, load);
  return load;
}

export async function preloadTerrainTiles(): Promise<void> {
  const entries = (Object.entries(TERRAIN_TILES) as [TerrainType, [string, string, string, string]][])
    .filter(([terrain]) => !hasTerrainAtlas(terrain));
  await Promise.allSettled(
    entries.flatMap(([terrain, variants]) => variants.map((_, i) => loadTerrainTile(terrain, i))),
  );
}

export function getTerrainTileImage(terrain: TerrainType, q: number, r: number): HTMLImageElement | null {
  const idx = Math.abs(q * 7 + r * 13) % 4;
  const image = cache.get(`${terrain}:${idx}`);
  if (!image && typeof Image !== 'undefined') void loadTerrainTile(terrain, idx).catch(() => {});
  return image ?? null;
}
