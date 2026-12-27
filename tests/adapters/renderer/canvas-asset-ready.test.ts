import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { notifyCanvasAssetReady, onCanvasAssetReady } from '@/adapters/renderer/canvas-asset-ready';

describe('canvas asset readiness signal (#1439)', () => {
  it('coalesces a burst of notifications into one listener call', async () => {
    const listener = vi.fn();
    const off = onCanvasAssetReady(listener);
    notifyCanvasAssetReady();
    notifyCanvasAssetReady();
    notifyCanvasAssetReady();
    expect(listener).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });

  it('fires again for a later burst and stops after unsubscribe', async () => {
    const listener = vi.fn();
    const off = onCanvasAssetReady(listener);
    notifyCanvasAssetReady();
    await Promise.resolve();
    notifyCanvasAssetReady();
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    notifyCanvasAssetReady();
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe('canvas image loaders announce readiness (#1439)', () => {
  const originalImage = (globalThis as { Image?: unknown }).Image;
  beforeEach(() => {
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    (globalThis as { Image?: unknown }).Image = FakeImage;
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
  });
  afterEach(() => {
    (globalThis as { Image?: unknown }).Image = originalImage;
    vi.unstubAllGlobals();
  });

  it('skips legacy terrain preloads when every biome has an atlas', async () => {
    const listener = vi.fn();
    const off = onCanvasAssetReady(listener);
    try {
      const { preloadTerrainTiles } = await import('@/adapters/renderer/terrain/terrain-tile-loader');
      await preloadTerrainTiles();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('a marker preload notifies when its image is cached', async () => {
    const listener = vi.fn();
    const off = onCanvasAssetReady(listener);
    const { preloadFarmMarker, getFarmMarkerImage } = await import('@/adapters/renderer/improvements/farm-marker');
    await preloadFarmMarker();
    await Promise.resolve();
    expect(getFarmMarkerImage()).not.toBeNull();
    expect(listener).toHaveBeenCalled();
    off();
  });

  it('#1620 the loyalty-pressure badge preload notifies the canvas when its image is cached', async () => {
    const listener = vi.fn();
    const off = onCanvasAssetReady(listener);
    const { preloadLoyaltyPressureBadgeMarker, getLoyaltyPressureBadgeMarkerImage } = await import(
      '@/adapters/renderer/improvements/loyalty-pressure-badge-marker'
    );
    await preloadLoyaltyPressureBadgeMarker();
    await Promise.resolve();
    expect(getLoyaltyPressureBadgeMarkerImage()).not.toBeNull();
    expect(listener).toHaveBeenCalled();
    off();
  });
});

describe('every canvas image cache is wired to the readiness signal (#1439)', () => {
  // png-sprite-canvas only feeds SpriteCache.loadCiv, whose commit announces readiness.
  // Static SVG decoding feeds the domain caches; those announce readiness after committing.
  const EXEMPT = new Set(['src/adapters/renderer/sprites/png/png-sprite-canvas.ts', 'src/adapters/renderer/static-svg-image.ts']);

  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
  }

  it('any src/adapters/renderer module creating an Image imports canvas-asset-ready', () => {
    const offenders = walk('src/adapters/renderer')
      .filter(path => /\.(ts|tsx)$/.test(path))
      .filter(path => !EXEMPT.has(path))
      .filter(path => /new Image\(/.test(readFileSync(path, 'utf8')))
      .filter(path => !/canvas-asset-ready/.test(readFileSync(path, 'utf8')));
    expect(offenders).toEqual([]);
  });
});

describe('immutable canvas preloads survive campaign restarts', () => {
  const loaders: Array<[string, string, () => Promise<unknown>]> = [
    ['terrain/wonder-tile-loader', 'preloadNaturalWonderTiles', () => import('../../../src/adapters/renderer/terrain/wonder-tile-loader') ],
    ['improvements/rail-segment-loader', 'preloadRailSegment', () => import('../../../src/adapters/renderer/improvements/rail-segment-loader') ],
    ['improvements/resource-outpost-marker', 'preloadOutpostMarker', () => import('../../../src/adapters/renderer/improvements/resource-outpost-marker') ],
    ['improvements/religion-badge-marker', 'preloadReligionBadgeMarker', () => import('../../../src/adapters/renderer/improvements/religion-badge-marker') ],
    ['improvements/loyalty-pressure-badge-marker', 'preloadLoyaltyPressureBadgeMarker', () => import('../../../src/adapters/renderer/improvements/loyalty-pressure-badge-marker') ],
    ['improvements/crisis-badge-markers', 'preloadCrisisBadgeMarkers', () => import('../../../src/adapters/renderer/improvements/crisis-badge-markers') ],
    ['improvements/fort-marker', 'preloadFortMarker', () => import('../../../src/adapters/renderer/improvements/fort-marker') ],
    ['improvements/farm-marker', 'preloadFarmMarker', () => import('../../../src/adapters/renderer/improvements/farm-marker') ],
    ['improvements/mine-marker', 'preloadMineMarker', () => import('../../../src/adapters/renderer/improvements/mine-marker') ],
    ['improvements/quarry-marker', 'preloadQuarryMarker', () => import('../../../src/adapters/renderer/improvements/quarry-marker') ],
    ['improvements/pasture-marker', 'preloadPastureMarker', () => import('../../../src/adapters/renderer/improvements/pasture-marker') ],
    ['improvements/plantation-marker', 'preloadPlantationMarker', () => import('../../../src/adapters/renderer/improvements/plantation-marker') ],
    ['improvements/camp-marker', 'preloadCampMarker', () => import('../../../src/adapters/renderer/improvements/camp-marker') ],
    ['improvements/watermill-marker', 'preloadWatermillMarker', () => import('../../../src/adapters/renderer/improvements/watermill-marker') ],
    ['improvements/lumber-camp-marker', 'preloadLumberCampMarker', () => import('../../../src/adapters/renderer/improvements/lumber-camp-marker') ],
  ];
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it('does not leak a Blob URL when constructing an image fails', async () => {
    vi.resetModules();
    vi.stubGlobal('Image', class { constructor() { throw new Error('Image unavailable'); } });
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    const { loadStaticSvgImage } = await import('../../../src/adapters/renderer/static-svg-image');
    await expect(loadStaticSvgImage('<svg/>')).rejects.toThrow('Image unavailable');
    expect(create).not.toHaveBeenCalled();
  });

  it('revokes a Blob URL when assigning the image URL fails', async () => {
    vi.resetModules();
    vi.stubGlobal('Image', class {
      onload = null;
      onerror = null;
      set src(_value: string) { throw new Error('Image URL unavailable'); }
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const { loadStaticSvgImage } = await import('../../../src/adapters/renderer/static-svg-image');
    await expect(loadStaticSvgImage('<svg/>')).rejects.toThrow('Image URL unavailable');
    expect(revoke).toHaveBeenCalledWith('blob:test');
  });
  it('revokes failed terrain URLs and retries only the failed image', async () => {
    vi.resetModules();
    const images: Array<{ onload: (() => void) | null; onerror: (() => void) | null }> = [];
    class ControlledImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() { images.push(this); }
      set src(_value: string) {}
    }
    vi.stubGlobal('Image', ControlledImage);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const { getTerrainTileImage } = await import('@/adapters/renderer/terrain/terrain-tile-loader');
    expect(getTerrainTileImage('snow', 0, 0)).toBeNull();
    expect(getTerrainTileImage('snow', 0, 0)).toBeNull();
    expect(images).toHaveLength(1);
    expect(getTerrainTileImage('snow', 1, 0)).toBeNull();
    expect(images).toHaveLength(2);
    images[0]!.onerror?.();
    images[1]!.onload?.();
    await vi.waitFor(() => expect(getTerrainTileImage('snow', 1, 0)).toBe(images[1]));
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(images[0]!.onload).toBeNull();
    expect(images[0]!.onerror).toBeNull();
    expect(getTerrainTileImage('snow', 0, 0)).toBeNull();
    expect(images).toHaveLength(3);
    images[2]!.onload?.();
    await vi.waitFor(() => expect(getTerrainTileImage('snow', 0, 0)).toBe(images[2]));
    expect(revoke).toHaveBeenCalledTimes(3);
  });
  it('falls back to a legacy tile and announces it when the overview atlas is missing', async () => {
    vi.resetModules();
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(value: string) {
        queueMicrotask(() => {
          if (value.endsWith('tundra-64.webp')) this.onerror?.();
          else this.onload?.();
        });
      }
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:legacy-tundra');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const { onCanvasAssetReady } = await import('@/adapters/renderer/canvas-asset-ready');
    const { getTerrainAtlasTile, usesLegacyTerrainArtwork } = await import('@/adapters/renderer/terrain/terrain-atlas');
    const { getTerrainTileImage } = await import('@/adapters/renderer/terrain/terrain-tile-loader');
    const listener = vi.fn();
    const off = onCanvasAssetReady(listener);
    try {
      expect(usesLegacyTerrainArtwork('tundra')).toBe(false);
      expect(getTerrainAtlasTile('tundra', 64, 0, 0)).toBeUndefined();
      await vi.waitFor(() => expect(usesLegacyTerrainArtwork('tundra')).toBe(true));
      expect(listener).toHaveBeenCalledTimes(1);
      expect(getTerrainTileImage('tundra', 0, 0)).toBeNull();
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
      expect(getTerrainTileImage('tundra', 0, 0)).not.toBeNull();
    } finally {
      off();
    }
  });

  it.each(loaders)('%s coalesces concurrent loads and reuses loaded images', async (_path, name, load) => {
    vi.resetModules();
    const images: Array<{ onload: (() => void) | null }> = [];
    class ControlledImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() { images.push(this); }
      set src(_value: string) {}
    }
    vi.stubGlobal('Image', ControlledImage);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const module = await (load as () => Promise<unknown>)() as Record<string, () => Promise<void>>;
    const first = module[name]!();
    const count = images.length;
    expect(count).toBeGreaterThan(0);
    const second = module[name]!();
    expect(images).toHaveLength(count);
    for (const image of images) image.onload?.();
    await Promise.all([first, second]);
    await module[name]!();
    expect(images).toHaveLength(count);
    expect(revoke).toHaveBeenCalledTimes(count);
    vi.restoreAllMocks();
  });

  it('isolates throwing readiness listeners and skips listeners unsubscribed during dispatch', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const later = vi.fn();
    const removed = vi.fn();
    let offRemoved = () => {};
    const offFirst = onCanvasAssetReady(() => {
      offRemoved();
      throw new Error('listener boom');
    });
    offRemoved = onCanvasAssetReady(removed);
    const offLater = onCanvasAssetReady(later);
    try {
      notifyCanvasAssetReady();
      await Promise.resolve();
      expect(removed).not.toHaveBeenCalled();
      expect(later).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      offFirst();
      offRemoved();
      offLater();
      errorSpy.mockRestore();
    }
  });

  it('revokes a static SVG Blob URL only once even if both onload and onerror fire', async () => {
    vi.resetModules();
    const captured: { onload?: () => void; onerror?: () => void } = {};
    class ControlledImage {
      private _onload: (() => void) | null = null;
      private _onerror: (() => void) | null = null;
      get onload() { return this._onload; }
      set onload(fn: (() => void) | null) { this._onload = fn; if (fn) captured.onload = fn; }
      get onerror() { return this._onerror; }
      set onerror(fn: (() => void) | null) { this._onerror = fn; if (fn) captured.onerror = fn; }
      set src(_value: string) {}
    }
    vi.stubGlobal('Image', ControlledImage);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:once');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const { loadStaticSvgImage } = await import('../../../src/adapters/renderer/static-svg-image');
    const loading = loadStaticSvgImage('<svg id="single-shot"/>');
    captured.onload?.();
    captured.onerror?.();
    await loading;
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('marks terrain overview missing and releases the sprite queue when atlas image.src throws synchronously', async () => {
    vi.resetModules();
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { throw new Error('CSP blocked webp'); }
    });
    const { getTerrainAtlasTile, usesLegacyTerrainArtwork } = await import('@/adapters/renderer/terrain/terrain-atlas');
    const { spriteLoadQueue, SPRITE_PRIORITY } = await import('@/adapters/renderer/sprites/sprite-loader');

    expect(getTerrainAtlasTile('desert', 64, 0, 0)).toBeUndefined();
    await vi.waitFor(() => expect(usesLegacyTerrainArtwork('desert')).toBe(true));

    const ran = vi.fn();
    await spriteLoadQueue.schedule(SPRITE_PRIORITY.visible, async () => { ran(); });
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('does not re-notify canvas readiness on repeated preloadRailSegment or preloadNaturalWonderTiles calls', async () => {
    vi.resetModules();
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cached');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const { onCanvasAssetReady } = await import('@/adapters/renderer/canvas-asset-ready');
    const { preloadRailSegment } = await import('@/adapters/renderer/improvements/rail-segment-loader');
    const { preloadNaturalWonderTiles } = await import('@/adapters/renderer/terrain/wonder-tile-loader');
    const listener = vi.fn();
    const off = onCanvasAssetReady(listener);
    try {
      await preloadRailSegment();
      await preloadNaturalWonderTiles();
      await Promise.resolve();
      const callsAfterFirst = listener.mock.calls.length;
      expect(callsAfterFirst).toBeGreaterThan(0);

      await preloadRailSegment();
      await preloadNaturalWonderTiles();
      await Promise.resolve();
      expect(listener).toHaveBeenCalledTimes(callsAfterFirst);
    } finally {
      off();
    }
  });
});
