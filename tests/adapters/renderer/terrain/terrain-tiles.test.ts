import { fixtureValue } from '../../../helpers/fixture-value';
import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TERRAIN_TILES } from '@/adapters/renderer/terrain/terrain-tiles';
import type { TerrainType } from '@/core/types';
import { createRegionalTerrainVariants, hasTerrainAtlas, terrainAtlasRect, selectTerrainAtlasTier, terrainAtlasVariant } from '@/adapters/renderer/terrain/terrain-atlas';

const ALL_TERRAIN_TYPES: TerrainType[] = [
  'grassland', 'plains', 'desert', 'tundra', 'snow',
  'forest', 'hills', 'mountain', 'ocean', 'coast',
  'jungle', 'swamp', 'volcanic',
];

describe('TERRAIN_TILES coverage', () => {
  it('has exactly 4 non-empty string variants for every TerrainType', () => {
    for (const terrain of ALL_TERRAIN_TYPES) {
      const variants = TERRAIN_TILES[terrain];
      expect(variants, `missing entry for terrain: ${terrain}`).toBeDefined();
      expect(variants.length, `${terrain} must have exactly 4 variants`).toBe(4);
      for (let i = 0; i < 4; i++) {
        expect(typeof variants[i], `${terrain} variant ${i} must be a string`).toBe('string');
        expect(fixtureValue(variants[i]).length, `${terrain} variant ${i} must be non-empty`).toBeGreaterThan(0);
      }
    }
  });
});

describe('terrain atlas', () => {
  it('ships each published atlas and its offline overview within the decoded asset budget', () => {
    const worker = readFileSync('public/sw.js', 'utf8');
    let decodedBytes = 0;
    let overviewBytes = 0;
    let downloadBytes = 0;
    for (const terrain of ALL_TERRAIN_TYPES) {
      expect(hasTerrainAtlas(terrain), `${terrain} must use its atlas in the renderer`).toBe(true);
      const provenance = JSON.parse(readFileSync(`design/terrain-atlas/${terrain}.json`, 'utf8'));
      expect(['gemini-nano-banana-2.1', 'gemini-3.1-flash-image']).toContain(provenance.model);
      expect(provenance.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(worker).toContain(`'/conquestoria/terrain-atlas/${terrain}-64.webp'`);
      for (const tier of [64, 128, 256] as const) {
        const name = `${terrain}-${tier}.webp`;
        const { width, height, sha256 } = provenance.assets[name];
        const cell = terrainAtlasRect(tier, 3);
        expect([width, height]).toEqual([cell.x + cell.width + 2, cell.y + cell.height + 2]);
        const bytes = readFileSync(`public/terrain-atlas/${name}`);
        expect(bytes.toString('ascii', 8, 12)).toBe('WEBP');
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(sha256);
        decodedBytes += width * height * 4;
        downloadBytes += bytes.length;
        if (tier === 64) overviewBytes += bytes.length;
      }
    }
    expect(decodedBytes).toBeLessThanOrEqual(24 * 1024 * 1024);
    expect(overviewBytes).toBeLessThanOrEqual(269_836);
    expect(downloadBytes).toBeLessThanOrEqual(4_071_030);
  });

  it('keeps the current resolution inside the pinch threshold buffer', () => {
    expect(selectTerrainAtlasTier(70, 64)).toBe(64);
    expect(selectTerrainAtlasTier(71, 64)).toBe(128);
    expect(selectTerrainAtlasTier(58, 128)).toBe(128);
    expect(selectTerrainAtlasTier(57, 128)).toBe(64);
    expect(selectTerrainAtlasTier(180, 64)).toBe(256);
  });

  it.each(['coast', 'hills'] as const)('varies %s by campaign while preserving all four cells', terrain => {
    const first = createRegionalTerrainVariants('alder', 80);
    const reopened = createRegionalTerrainVariants('alder', 80);
    const second = createRegionalTerrainVariants('chalk', 80);
    const sample = (select: typeof first) => Array.from({ length: 80 * 16 }, (_, i) =>
      select(terrain, i % 80, 10 + Math.floor(i / 80)));
    const variants = sample(first);
    expect(new Set(variants)).toEqual(new Set([0, 1, 2, 3]));
    expect(sample(reopened)).toEqual(variants);
    expect(sample(second)).not.toEqual(variants);
  });

  it('breaks up straight runs of identical coast and hill stamps', () => {
    const select = createRegionalTerrainVariants('alder', 0);
    for (const terrain of ['coast', 'hills'] as const) {
      for (let q = 2; q < 18; q++) {
        for (let r = 2; r < 18; r++) {
          for (const [dq, dr] of [[1, 0], [0, 1], [1, -1]] as const) {
            const stamps = [0, 1, 2].map(step => select(terrain, q + step * dq, r + step * dr));
            expect(new Set(stamps).size, `${terrain} at ${q},${r} along ${dq},${dr}`).toBeGreaterThan(1);
          }
        }
      }
    }
  });

  it('keeps east and west render copies identical and leaves other biomes coordinate-based', () => {
    const select = createRegionalTerrainVariants('chalk', 53);
    for (const r of [0, 7, 15, 22]) {
      for (const q of [0, 1, 51, 52]) {
        expect(select('coast', q - 53, r)).toBe(select('coast', q, r));
        expect(select('hills', q + 53, r)).toBe(select('hills', q, r));
        expect(select('forest', q, r)).toBe(terrainAtlasVariant(q, r));
      }
    }
  });

  it('uses a fixed regional seed for campaigns without an identity', () => {
    const legacy = createRegionalTerrainVariants(undefined, 53);
    const empty = createRegionalTerrainVariants('', 53);
    for (const q of [0, 5, 13, 32, 52]) {
      expect(legacy('coast', q, 17)).toBe(empty('coast', q, 17));
      expect(legacy('hills', q, 18)).toBe(empty('hills', q, 18));
    }
  });

  it('selects the four canonical variants and skips the padded atlas gutters', () => {
    expect(terrainAtlasRect(64, 0)).toEqual({ x: 2, y: 2, width: 56, height: 64 });
    expect(terrainAtlasRect(64, 1)).toEqual({ x: 62, y: 2, width: 56, height: 64 });
    expect(terrainAtlasRect(64, 2)).toEqual({ x: 2, y: 70, width: 56, height: 64 });
    expect(terrainAtlasRect(64, 3)).toEqual({ x: 62, y: 70, width: 56, height: 64 });
    expect(new Set(Array.from({ length: 32 }, (_, q) => terrainAtlasVariant(q, 0))).size).toBe(4);
  });
});

describe('wonder-tile-loader', () => {
  it('deduplicates concurrent preloadNaturalWonderTiles() calls while loads are in flight', async () => {
    vi.resetModules();
    const resolvers: Array<() => void> = [];
    const loadStaticSvgImage = vi.fn(() => new Promise<HTMLImageElement>(resolve => {
      resolvers.push(() => resolve({} as HTMLImageElement));
    }));
    const notifyCanvasAssetReady = vi.fn();
    vi.doMock('@/adapters/renderer/static-svg-image', () => ({ loadStaticSvgImage }));
    vi.doMock('@/adapters/renderer/canvas-asset-ready', () => ({ notifyCanvasAssetReady }));
    try {
      const { NATURAL_WONDER_TILES } = await import('@/adapters/renderer/terrain/wonder-tiles');
      const { preloadNaturalWonderTiles, getNaturalWonderTileImage } = await import('@/adapters/renderer/terrain/wonder-tile-loader');
      const tileCount = Object.keys(NATURAL_WONDER_TILES).length;

      const first = preloadNaturalWonderTiles();
      const second = preloadNaturalWonderTiles();
      expect(loadStaticSvgImage).toHaveBeenCalledTimes(tileCount);

      for (const done of resolvers) done();
      await Promise.all([first, second]);

      expect(notifyCanvasAssetReady).toHaveBeenCalledTimes(tileCount);
      expect(getNaturalWonderTileImage('mount_olympus')).not.toBeNull();
    } finally {
      vi.doUnmock('@/adapters/renderer/static-svg-image');
      vi.doUnmock('@/adapters/renderer/canvas-asset-ready');
      vi.resetModules();
    }
  });
});
