import type { Draft } from '@/kernel/immutability';
import { describe, expect, it, vi } from 'vitest';
import type { GameMap } from '@/core/types';
import type { VisibilityMap } from '@/domain/visibility/visibility.types';
import { drawFogOfWar } from '@/adapters/renderer/fog-renderer';
import { Camera } from '@/application/view-models/camera';
import { hexKey, hexToPixel, HEX_CORNERS_POINTY } from '@/kernel/hex-utils';
import { getHorizontalWrapRenderCoords } from '@/adapters/renderer/wrap-rendering';

function createWrappedMap(width: number, height: number): Draft<GameMap> {
  const tiles: Draft<GameMap['tiles']> = {};
  for (let q = 0; q < width; q++) {
    for (let r = 0; r < height; r++) {
      tiles[hexKey({ q, r })] = {
        coord: { q, r },
        terrain: 'grassland',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        owner: null,
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
      };
    }
  }

  return {
    width,
    height,
    wrapsHorizontally: true,
    tiles,
    rivers: [],
  };
}

function createVisibility(map: GameMap): Draft<VisibilityMap> {
  const visibility: Draft<VisibilityMap> = { tiles: {} };
  for (const key of Object.keys(map.tiles)) {
    visibility.tiles[key] = 'unexplored';
  }
  return visibility;
}

function createContext(): CanvasRenderingContext2D {
  return {
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    fillStyle: '',
  } as unknown as CanvasRenderingContext2D;
}

describe('drawFogOfWar', () => {
  it('visits only the visible canonical tiles and preserves wrap-copy draw order', () => {
    const width = 100;
    const height = 60;
    const camera = new Camera();
    camera.setViewport(285, 167);
    camera.zoom = 0.85;
    camera.centerOn({ q: width, r: 28 });
    camera.pan(0.4, -0.3);

    const expected: number[][] = [];
    let expectedReads = 0;
    const size = camera.hexSize * camera.zoom;
    const corner = HEX_CORNERS_POINTY[0]!;
    for (let r = 0; r < height; r++) {
      for (let q = 0; q < width; q++) {
        const copies = getHorizontalWrapRenderCoords({ q, r }, width, camera)
          .filter(coord => camera.isHexVisible(coord));
        if (copies.length > 0) expectedReads++;
        for (const copy of copies) {
          const pixel = hexToPixel(copy, camera.hexSize);
          const center = camera.worldToScreen(pixel.x, pixel.y);
          expected.push([center.x + corner.dx * size, center.y + corner.dy * size]);
        }
      }
    }

    const read = vi.fn(() => 'fog');
    const visibility: Draft<VisibilityMap> = { tiles: new Proxy({}, { get: read }) };
    const ctx = createContext();
    drawFogOfWar(ctx, visibility, width, height, camera, true);

    expect(expectedReads).toBeGreaterThan(0);
    expect(expectedReads).toBeLessThan(width * height / 10);
    expect(ctx.moveTo).toHaveBeenCalledTimes(expected.length);
    expect(vi.mocked(ctx.moveTo).mock.calls).toEqual(expected);
    expect(read).toHaveBeenCalledTimes(expectedReads);
  });

  it('renders fog overlays for visible wrap ghost tiles at the horizontal edge', () => {
    const map = createWrappedMap(5, 3);
    const visibility = createVisibility(map);
    const ctx = createContext();
    const camera = new Camera();
    camera.setViewport(320, 240);
    camera.centerOn({ q: 5, r: 1 });

    drawFogOfWar(ctx, visibility, map.width, map.height, camera, map.wrapsHorizontally);

    expect(ctx.fill).toHaveBeenCalled();
    expect((ctx.moveTo as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(6);
  });

  it('renders multiple wrapped fog copies when a wide low-zoom viewport spans repeated map columns', () => {
    const map = createWrappedMap(5, 3);
    const visibility = createVisibility(map);
    const ctx = createContext();
    const camera = new Camera();
    camera.setViewport(1200, 240);
    camera.zoom = 0.3;
    camera.centerOn({ q: 5, r: 1 });

    drawFogOfWar(ctx, visibility, map.width, map.height, camera, map.wrapsHorizontally);

    expect((ctx.fill as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(map.width * map.height);
  });
});
