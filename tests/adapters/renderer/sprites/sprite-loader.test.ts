// @vitest-environment jsdom
import { describe, it, expect, beforeAll, vi } from 'vitest';

// Mock URL and Image before importing the module under test
vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');
vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);

// Auto-fire onload when src is set — jsdom doesn't load blob URLs natively
Object.defineProperty(HTMLImageElement.prototype, 'src', {
  set(_val: string) { Promise.resolve().then(() => this.onload?.(new Event('load'))); },
  get() { return this._src ?? ''; },
  configurable: true,
});

import {
  SPRITE_DIAGNOSTIC_METADATA,
  getSpriteDiagnosticMetadata,
  spriteCache,
  initSprites,
} from '@/adapters/renderer/sprites/sprite-loader';
import { allSpriteDemand } from '../../../helpers/sprite-demand';

describe('SpriteCache before initSprites', () => {
  it('getUnit returns null before any load', () => {
    expect(spriteCache.getUnit('warrior', 'player')).toBeNull();
  });

  it('getBuilding returns null before any load', () => {
    expect(spriteCache.getBuilding('granary', 'player')).toBeNull();
  });

  it('getUnit does not throw for unknown civ', () => {
    expect(() => spriteCache.getUnit('settler', 'nonexistent')).not.toThrow();
  });
});

describe('SpriteCache after initSprites', () => {
  beforeAll(async () => {
    await initSprites({ player: '#4a90d9' }, allSpriteDemand(['player']));
  });

  it('getUnit returns an HTMLImageElement', () => {
    expect(spriteCache.getUnit('warrior', 'player')).toBeInstanceOf(HTMLImageElement);
  });

  it('getBuilding returns an HTMLImageElement', () => {
    expect(spriteCache.getBuilding('granary', 'player')).toBeInstanceOf(HTMLImageElement);
  });

  it('getUnit returns null for an uncached civ', () => {
    expect(spriteCache.getUnit('warrior', 'uncached-civ')).toBeNull();
  });

  it('getUnitMotion returns moving frames for a loaded civ', () => {
    expect(spriteCache.getUnitMotion('warrior', 'player', 'move-a')).toBeInstanceOf(HTMLImageElement);
    expect(spriteCache.getUnitMotion('warrior', 'player', 'move-b')).toBeInstanceOf(HTMLImageElement);
  });

  it('getUnitMotion returns null for an uncached civ', () => {
    expect(spriteCache.getUnitMotion('warrior', 'uncached-civ', 'move-a')).toBeNull();
  });

  it('can load a neutral owner unit sprites on demand', async () => {
    spriteCache.ensureUnit('warrior', 'mc-on-demand-test', '#8a6f2a');

    await new Promise(resolve => setTimeout(resolve, 0));

    expect(spriteCache.getUnit('warrior', 'mc-on-demand-test')).toBeInstanceOf(HTMLImageElement);
    expect(spriteCache.getUnitMotion('warrior', 'mc-on-demand-test', 'move-a')).toBeInstanceOf(HTMLImageElement);
  });

  it('loads pirate units once under the neutral pirate owner family', () => {
    expect(spriteCache.getUnit('pirate_galley', 'pirates')).toBeInstanceOf(HTMLImageElement);
    expect(spriteCache.getUnit('pirate_mothership', 'pirates')).toBeInstanceOf(HTMLImageElement);
  });

  it('loads every pirate headquarters image and returns null for missing IDs', () => {
    expect(spriteCache.getLandmark('pirate_enclave_stage_1')).toBeInstanceOf(HTMLImageElement);
    expect(spriteCache.getLandmark('pirate_flotilla_stage_5')).toBeInstanceOf(HTMLImageElement);
    expect(spriteCache.getLandmark('missing')).toBeNull();
  });

  it('attaches immutable, non-enumerable diagnostic provenance to cached sprites', () => {
    const unit = spriteCache.getUnit('warrior', 'player')!;
    const building = spriteCache.getBuilding('granary', 'player')!;
    const landmark = spriteCache.getLandmark('pirate_enclave_stage_1')!;

    expect(getSpriteDiagnosticMetadata(unit)).toEqual({
      kind: 'unit', itemId: 'warrior', civilization: 'player', motion: 'idle',
    });
    expect(getSpriteDiagnosticMetadata(building)).toEqual({
      kind: 'building', itemId: 'granary', civilization: 'player',
    });
    expect(getSpriteDiagnosticMetadata(landmark)).toEqual({
      kind: 'landmark', itemId: 'pirate_enclave_stage_1', civilization: 'pirates',
    });
    expect(Object.keys(unit)).not.toContain(String(SPRITE_DIAGNOSTIC_METADATA));
    expect(Object.isFrozen(getSpriteDiagnosticMetadata(unit))).toBe(true);
  });

  it('revokes blob URL and detaches image handlers when SVG image.src throws synchronously', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!;
    const createdImages: HTMLImageElement[] = [];
    const revokeSpy = vi.mocked(URL.revokeObjectURL);
    revokeSpy.mockClear();
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      set(_val: string) {
        createdImages.push(this);
        throw new Error('sync image src error');
      },
      get() { return ''; },
      configurable: true,
    });
    try {
      spriteCache.registerCiv('sync-fail-civ', '#123456');
      await expect(spriteCache.request('granary', 'sync-fail-civ')).rejects.toThrow('sync image src error');
      expect(createdImages.length).toBeGreaterThan(0);
      expect(revokeSpy).toHaveBeenCalledTimes(createdImages.length);
      for (const img of createdImages) {
        expect(img.onload).toBeNull();
        expect(img.onerror).toBeNull();
      }
    } finally {
      Object.defineProperty(HTMLImageElement.prototype, 'src', originalDescriptor);
    }
  });

  it('shares the in-flight promise across overlapping request() calls instead of resolving early', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!;
    const pendingImages: HTMLImageElement[] = [];
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      set(_val: string) { pendingImages.push(this); },
      get() { return ''; },
      configurable: true,
    });
    try {
      spriteCache.registerCiv('overlap-civ', '#654321');
      const first = spriteCache.request('granary', 'overlap-civ');
      const second = spriteCache.request('granary', 'overlap-civ');
      expect(second).toBe(first);

      let secondResolved = false;
      void second.then(() => { secondResolved = true; });
      await vi.waitFor(() => expect(pendingImages.length).toBeGreaterThan(0));
      expect(secondResolved).toBe(false);

      while (pendingImages.length > 0) {
        pendingImages.shift()!.onload?.(new Event('load'));
        await Promise.resolve();
      }
      await second;
      expect(secondResolved).toBe(true);
      expect(spriteCache.getBuilding('granary', 'overlap-civ')).toBeInstanceOf(HTMLImageElement);
    } finally {
      Object.defineProperty(HTMLImageElement.prototype, 'src', originalDescriptor);
    }
  });
});
