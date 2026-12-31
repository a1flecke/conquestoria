import { djb2XorUnsigned } from '@/kernel/deterministic-hash';
import { requireIndex } from '@/kernel/record-entry';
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

function terrainCoordinateHash(q: number, r: number, salt: number): number {
  let hash = Math.imul(q, 0x1f123bb5) ^ Math.imul(r, 0x5f356495) ^ salt;
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  return (hash ^ (hash >>> 16)) >>> 0;
}

export function terrainAtlasVariant(q: number, r: number): number {
  return terrainCoordinateHash(q, r, 0) & 3;
}

export type TerrainVariantSelector = (terrain: TerrainType, q: number, r: number) => number;

const REGION_SPACING = 10;
const COAST_VARIANTS = [0, 1, 2, 3] as const; // Calm shallows, textured shallows
const HILL_VARIANTS = [0, 3, 1, 2] as const; // Broad ridges, clustered ridges

/** Cosmetic selection on canonical coordinates, independent of visibility, tier and game RNG (#2384). */
export function createRegionalTerrainVariants(gameId: string | undefined, wrapWidth: number): TerrainVariantSelector {
  const salt = djb2XorUnsigned(gameId || 'legacy-terrain');
  const columns = wrapWidth > 0 ? Math.max(2, Math.round(wrapWidth / REGION_SPACING)) : 0;
  const horizontalScale = columns > 0 ? columns / wrapWidth : 1 / REGION_SPACING;
  const regionSalt = salt ^ 0x38f29e43;
  const weight = (x: number, y: number) => 56 + (terrainCoordinateHash(x, y, regionSalt) & 1) * 144;

  return (terrain, q, r) => {
    // Production passes charted coordinates. Normalize wrapped copies for other callers.
    const column = wrapWidth > 0 && (q < 0 || q >= wrapWidth) ? ((q % wrapWidth) + wrapWidth) % wrapWidth : q;
    if (terrain !== 'coast' && terrain !== 'hills') return terrainAtlasVariant(column, r);

    // Sample a continuous field in the rendered horizontal axis of the axial grid.
    const x = (column + r * 0.5) * horizontalScale;
    const y = r / REGION_SPACING;
    const left = Math.floor(x);
    const top = Math.floor(y);
    const across = x - left;
    const down = y - top;
    const a = columns ? left % columns : left;
    const b = columns ? (left + 1) % columns : left + 1;
    const upper = weight(a, top) * (1 - across) + weight(b, top) * across;
    const lower = weight(a, top + 1) * (1 - across) + weight(b, top + 1) * across;
    const cutoff = upper * (1 - down) + lower * down;

    // Bias which pair appears without losing either pair or its local variation.
    const local = terrainCoordinateHash(column, r, salt);
    const pair = ((local >>> 8) & 255) < cutoff ? 2 : 0;
    const variants = terrain === 'coast' ? COAST_VARIANTS : HILL_VARIANTS;
    // Two of the three phases use opposite stamps, so straight runs break up
    // without reading neighboring tiles. The third phase still varies locally.
    const phase = (column - r) % 3;
    const color = phase < 0 ? phase + 3 : phase;
    const withinPair = color < 2 ? color : local & 1;
    return requireIndex(variants, pair + (withinPair ^ ((salt >>> 16) & 1)));
  };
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

export function getTerrainAtlasTile(
  terrain: TerrainType, tier: TerrainAtlasTier, q: number, r: number, selectVariant?: TerrainVariantSelector,
) {
  if (!hasTerrainAtlas(terrain)) return undefined;
  requestTerrainAtlas(terrain, 64);
  requestTerrainAtlas(terrain, tier);
  for (let i = TIERS.indexOf(tier); i >= 0; i--) {
    const fallbackTier = TIERS[i];
    const tiles = atlases.get(`${terrain}-${fallbackTier}`);
    if (tiles) return tiles[selectVariant?.(terrain, q, r) ?? terrainAtlasVariant(q, r)];
  }
  return undefined;
}
