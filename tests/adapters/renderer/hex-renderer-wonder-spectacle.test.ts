import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import type { Camera } from '@/application/view-models/camera';
import type { GameMap } from '@/core/types';
import { drawHexMap } from '@/adapters/renderer/hex-renderer';

vi.mock('@/adapters/renderer/wonders/natural-wonder-renderer', () => ({
  drawNaturalWonderLandmark: vi.fn(),
}));

class MockCanvasContext {
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 0;
  font = '';
  textAlign: CanvasTextAlign = 'start';
  textBaseline: CanvasTextBaseline = 'alphabetic';
  globalAlpha = 1;

  save(): void {}
  restore(): void {}
  beginPath(): void {}
  moveTo(): void {}
  lineTo(): void {}
  bezierCurveTo(): void {}
  arc(): void {}
  closePath(): void {}
  fill(): void {}
  fillText(): void {}
  stroke(): void {}
}

function makeMap(): Draft<GameMap> {
  return draftOf({
    width: 2,
    height: 1,
    wrapsHorizontally: false,
    rivers: [],
    tiles: {
      '0,0': {
        coord: { q: 0, r: 0 },
        terrain: 'grassland',
        elevation: 'flat',
        movementCost: 1,
        owner: 'player',
        improvement: 'none',
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
      },
      '1,0': {
        coord: { q: 1, r: 0 },
        terrain: 'grassland',
        elevation: 'flat',
        movementCost: 1,
        owner: 'ai-1',
        improvement: 'none',
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
      },
    },
  } as unknown as GameMap);
}

function makeCamera(): Camera {
  return {
    hexSize: 48,
    zoom: 1,
    isHexVisible: () => true,
    worldToScreen: (x: number, y: number) => ({ x, y }),
  } as unknown as Camera;
}

describe('hex renderer wonder spectacle integration', () => {
  it('passes low zoom state to natural wonder rendering', async () => {
    const { drawNaturalWonderLandmark } = await import('@/adapters/renderer/wonders/natural-wonder-renderer');
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const map = makeMap();
    const tile0 = fixtureValue(map.tiles['0,0']);
    tile0.wonder = 'great_volcano';
    const camera = { ...makeCamera(), zoom: 0.35 };
    const view = {
      viewerId: 'player',
      revisionKey: 'test:player:1',
      dirtyTileKeys: [] as const,
      map: { width: map.width, height: map.height, wrapsHorizontally: map.wrapsHorizontally },
      tileDrawOrder: ['0,0', '1,0'],
      tiles: {
        '0,0': {
          visibility: 'visible' as const,
          presentationKind: 'live' as const,
          coord: { q: 0, r: 0 },
          terrain: 'grassland' as const,
          elevation: 'lowland' as const,
          resource: null,
          improvement: 'none' as const,
          improvementTurnsLeft: 0,
          fortTier: 'fort' as const,
          owner: 'player',
          showOwnerBorder: true,
          hasRiver: false,
          wonder: 'great_volcano',
          hasRoad: false,
          hasRail: false,
          isDevastated: false,
          isVillage: false,
          hasProjectedCity: false,
        },
        '1,0': {
          visibility: 'visible' as const,
          presentationKind: 'live' as const,
          coord: { q: 1, r: 0 },
          terrain: 'grassland' as const,
          elevation: 'lowland' as const,
          resource: null,
          improvement: 'none' as const,
          improvementTurnsLeft: 0,
          fortTier: 'fort' as const,
          owner: 'ai-1',
          showOwnerBorder: true,
          hasRiver: false,
          wonder: null,
          hasRoad: false,
          hasRail: false,
          isDevastated: false,
          isVillage: false,
          hasProjectedCity: false,
        },
      },
    };

    drawHexMap(ctx, view, camera as Camera);

    expect(drawNaturalWonderLandmark).toHaveBeenCalledWith(expect.objectContaining({
      wonderId: 'great_volcano',
      lowZoom: true,
      presentationKind: 'live',
    }));
  });
});
