import { afterAll, describe, expect, it, vi } from 'vitest';

// #2056 B4: the application reads where things are drawn through `MapRenderer` (the e2e harness clicks on it). The loop
// must answer from what it draws: its published state, that state's viewer and its own camera, and nothing before a state.
const geometry = vi.hoisted(() => ({
  copies: vi.fn(() => [{ x: 1, y: 2 }]),
  slots: vi.fn(() => [{ center: { x: 3, y: 4 }, bounds: { x: 0, y: 0, width: 1, height: 1, left: 0, right: 1, top: 0, bottom: 1 } }]),
}));
vi.mock('@/adapters/renderer/city-renderer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/adapters/renderer/city-renderer')>()),
  getVisibleHexViewportCopies: geometry.copies,
  getVisibleCityBadgeSlots: geometry.slots,
}));

import { RenderLoop } from '@/adapters/renderer/render-loop';
import { createNewGame } from '@/engine/setup/game-state';
import { projectMapRenderView } from '@/application/view-models/map-render-view';

function createCanvas(): HTMLCanvasElement {
  const ctx = new Proxy({}, { get: (_target, key) => (key === 'canvas' ? undefined : vi.fn()) });
  return {
    getContext: () => ctx as unknown as CanvasRenderingContext2D,
    getBoundingClientRect: () => ({ width: 320, height: 240 }),
  } as unknown as HTMLCanvasElement;
}

describe('RenderLoop geometry queries', () => {
  // The loop reads the device pixel ratio when it sizes its canvas (node environment, as render-loop-wrap.test.ts).
  vi.stubGlobal('window', { devicePixelRatio: 1 });
  afterAll(() => vi.unstubAllGlobals());

  it('answers nothing before it has a state to draw', () => {
    const loop = new RenderLoop(createCanvas());
    expect(loop.visibleHexCopies({ q: 0, r: 0 })).toEqual([]);
    expect(loop.cityBadgeSlots('city-1', 'production')).toEqual([]);
    expect(geometry.copies).not.toHaveBeenCalled();
    expect(geometry.slots).not.toHaveBeenCalled();
  });

  it("answers from the published render view and the loop's own camera", () => {
    const loop = new RenderLoop(createCanvas());
    const state = createNewGame(undefined, 'render-loop-geometry', 'small');
    state.currentPlayer = 'player';
    const view = projectMapRenderView(state);
    loop.setRenderView(view);

    expect(loop.visibleHexCopies({ q: 2, r: 3 })).toEqual([{ x: 1, y: 2 }]);
    expect(geometry.copies).toHaveBeenCalledWith(view, loop.camera, { q: 2, r: 3 });

    expect(loop.cityBadgeSlots('city-1', 'production')).toHaveLength(1);
    expect(geometry.slots).toHaveBeenCalledWith(view, loop.camera, 'city-1', 'production');
  });
});
