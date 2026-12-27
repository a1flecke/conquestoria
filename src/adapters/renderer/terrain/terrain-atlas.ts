import { requireIndex } from '@/systems/record-entry';
import { resolveAppAssetUrl } from '@/application/view-models/asset-url';
import { notifyCanvasAssetReady } from '../canvas-asset-ready';
import { SPRITE_PRIORITY, spriteLoadQueue } from '../sprites/sprite-loader';
import type { TERRAIN_TILES } from './terrain-tiles';

type TerrainType = keyof typeof TERRAIN_TILES;

const TIERS = [64, 128, 256] as const;
const GUTTER = 2;
const HYSTERESIS = 0.1;
const ATLAS_TERRAINS: ReadonlySet<TerrainType> = new Set([
  'grassland', 'plains', 'desert', 'forest', 'hills', 'mountain', 'ocean', 'coast',
  'tundra', 'snow', 'jungle', 'swamp', 'volcanic',
]);

export type TerrainAtlasTier = typeof TIERS[number];

export function selectTerrainAtlasTier(pixels: number, current?: TerrainAtlasTier): TerrainAtlasTier {
  let tier = TIERS.indexOf(current ?? 64);
  const buffer = current === undefined ? 0 : HYSTERESIS;
  while (tier < TIERS.length - 1 && pixels > requireIndex(TIERS, tier) * (1 + buffer)) tier++;
  while (tier > 0 && pixels < requireIndex(TIERS, tier - 1) * (1 - buffer)) tier--;
  return requireIndex(TIERS, tier);
}

export function terrainAtlasVariant(q: number, r: number): number {
  let hash = Math.imul(q, 0x1f123bb5) ^ Math.imul(r, 0x5f356495);
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  return (hash ^ (hash >>> 16)) & 3;
}

function cellWidth(height: TerrainAtlasTier): number {
  return 2 * Math.round(height * Math.sqrt(3) / 4);
}

export function terrainAtlasRect(height: TerrainAtlasTier, variant: number) {
  const width = cellWidth(height);
  return {
    x: variant % 2 * (width + 2 * GUTTER) + GUTTER,
    y: Math.floor(variant / 2) * (height + 2 * GUTTER) + GUTTER,
    width,
    height,
  };
}

const cells = new Map(TIERS.map(tier => [tier,
  Array.from({ length: 4 }, (_, variant) => terrainAtlasRect(tier, variant)),
]));
type AtlasTile = { atlas: HTMLImageElement; rect: ReturnType<typeof terrainAtlasRect> };
const atlases = new Map<string, AtlasTile[]>();
const requested = new Set<string>();
const missingOverview = new Set<TerrainType>();

export function hasTerrainAtlas(terrain: TerrainType): boolean {
  return ATLAS_TERRAINS.has(terrain);
}

function requestTerrainAtlas(terrain: TerrainType, tier: TerrainAtlasTier): void {
  const key = `${terrain}-${tier}`;
  if (requested.has(key) || typeof Image === 'undefined') return;
  requested.add(key);
  void spriteLoadQueue.schedule(SPRITE_PRIORITY.visible, () => new Promise<void>(resolve => {
    const image = new Image();
    type AtlasLoadState = 'pending' | 'settled';
    let loadState: AtlasLoadState = 'pending';
    const finish = () => {
      if (loadState !== 'pending') return;
      loadState = 'settled';
      image.onload = null;
      image.onerror = null;
      resolve();
    };
    const unavailable = () => {
      if (loadState !== 'pending') return;
      if (tier === 64) {
        missingOverview.add(terrain);
        notifyCanvasAssetReady();
      }
      finish();
    };
    image.onload = () => {
      if (loadState !== 'pending') return;
      const expectedWidth = 2 * (cellWidth(tier) + 2 * GUTTER);
      const expectedHeight = 2 * (tier + 2 * GUTTER);
      if (image.naturalWidth !== expectedWidth || image.naturalHeight !== expectedHeight) {
        unavailable();
        return;
      }
      atlases.set(key, cells.get(tier)!.map(rect => ({ atlas: image, rect })));
      notifyCanvasAssetReady();
      finish();
    };
    image.onerror = unavailable;
    try {
      image.src = resolveAppAssetUrl(`terrain-atlas/${key}.webp`);
    } catch {
      unavailable();
    }
  })).catch(() => {});
}

export function usesLegacyTerrainArtwork(terrain: TerrainType): boolean {
  return !hasTerrainAtlas(terrain) || missingOverview.has(terrain);
}

export function getTerrainAtlasTile(terrain: TerrainType, tier: TerrainAtlasTier, q: number, r: number) {
  if (!hasTerrainAtlas(terrain)) return undefined;
  requestTerrainAtlas(terrain, 64);
  requestTerrainAtlas(terrain, tier);
  for (let i = TIERS.indexOf(tier); i >= 0; i--) {
    const fallbackTier = TIERS[i];
    const tiles = atlases.get(`${terrain}-${fallbackTier}`);
    if (tiles) return tiles[terrainAtlasVariant(q, r)];
  }
  return undefined;
}
