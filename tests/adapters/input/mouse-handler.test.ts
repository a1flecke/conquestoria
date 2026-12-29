// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { MouseHandler } from '@/adapters/input/mouse-handler';
import type { InputCallbacks } from '@/adapters/input/touch-handler';

function makeSpyCamera() {
  const pans: Array<{ dx: number; dy: number }> = [];
  return {
    pans,
    pan: (dx: number, dy: number) => { pans.push({ dx, dy }); },
    smoothZoom: vi.fn(),
    screenToHex: vi.fn((x: number, y: number) => ({ q: x, r: y })),
  } as any;
}

describe('MouseHandler (#1830)', () => {
  it('fires onHexTap for a clean click with minimal jitter', () => {
    const canvas = document.createElement('canvas');
    const camera = makeSpyCamera();
    const callbacks: InputCallbacks = { onHexTap: vi.fn(), onHexLongPress: vi.fn() };
    const mh = new MouseHandler(canvas, camera, callbacks);

    canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, buttons: 1, clientX: 100, clientY: 100 }));
    canvas.dispatchEvent(new MouseEvent('mousemove', { button: 0, buttons: 1, clientX: 102, clientY: 101 }));
    canvas.dispatchEvent(new MouseEvent('mouseup', { button: 0, buttons: 0, clientX: 102, clientY: 101 }));

    expect(callbacks.onHexTap).toHaveBeenCalledTimes(1);
    expect(callbacks.onHexTap).toHaveBeenCalledWith({ q: 102, r: 101 });
    mh.destroy();
  });

  it('treats a slow drag (small per-event deltas totaling > 3px) as a pan, never a hex tap', () => {
    const canvas = document.createElement('canvas');
    const camera = makeSpyCamera();
    const callbacks: InputCallbacks = { onHexTap: vi.fn(), onHexLongPress: vi.fn() };
    const mh = new MouseHandler(canvas, camera, callbacks);

    canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, buttons: 1, clientX: 100, clientY: 100 }));
    for (let step = 1; step <= 10; step++) {
      canvas.dispatchEvent(new MouseEvent('mousemove', {
        button: 0,
        buttons: 1,
        clientX: 100 + step * 2,
        clientY: 100,
      }));
    }
    canvas.dispatchEvent(new MouseEvent('mouseup', { button: 0, buttons: 0, clientX: 120, clientY: 100 }));

    expect(callbacks.onHexTap).not.toHaveBeenCalled();
    expect(camera.pans.reduce((sum: number, p: { dx: number }) => sum + p.dx, 0)).toBe(20);
    mh.destroy();
  });

  it('ignores mousemove and mouseup when the drag started outside the canvas (no stale lastMouse jump)', () => {
    const canvas = document.createElement('canvas');
    const camera = makeSpyCamera();
    const callbacks: InputCallbacks = { onHexTap: vi.fn(), onHexLongPress: vi.fn() };
    const mh = new MouseHandler(canvas, camera, callbacks);

    // No mousedown on canvas — pointer enters with left button already held from an outside drag.
    canvas.dispatchEvent(new MouseEvent('mousemove', { button: 0, buttons: 1, clientX: 350, clientY: 250 }));
    canvas.dispatchEvent(new MouseEvent('mouseup', { button: 0, buttons: 0, clientX: 350, clientY: 250 }));

    expect(camera.pans).toHaveLength(0);
    expect(callbacks.onHexTap).not.toHaveBeenCalled();
    mh.destroy();
  });

  it('ignores non-primary mouseup so releasing right-click does not cancel an active left press', () => {
    const canvas = document.createElement('canvas');
    const camera = makeSpyCamera();
    const callbacks: InputCallbacks = { onHexTap: vi.fn(), onHexLongPress: vi.fn() };
    const mh = new MouseHandler(canvas, camera, callbacks);

    canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, buttons: 1, clientX: 80, clientY: 90 }));
    canvas.dispatchEvent(new MouseEvent('mouseup', { button: 2, buttons: 1, clientX: 80, clientY: 90 }));
    canvas.dispatchEvent(new MouseEvent('mouseup', { button: 0, buttons: 0, clientX: 80, clientY: 90 }));

    expect(callbacks.onHexTap).toHaveBeenCalledTimes(1);
    expect(callbacks.onHexTap).toHaveBeenCalledWith({ q: 80, r: 90 });
    mh.destroy();
  });

  it('resets gesture on off-canvas mouseup so dragging back onto the canvas later never jumps from stale coordinates', () => {
    const canvas = document.createElement('canvas');
    const outside = document.createElement('div');
    document.body.append(canvas, outside);
    const camera = makeSpyCamera();
    const callbacks: InputCallbacks = { onHexTap: vi.fn(), onHexLongPress: vi.fn() };
    const mh = new MouseHandler(canvas, camera, callbacks);

    canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, buttons: 1, clientX: 50, clientY: 50, bubbles: true }));
    outside.dispatchEvent(new MouseEvent('mouseup', { button: 0, buttons: 0, clientX: 300, clientY: 300, bubbles: true }));
    // Later, pointer enters canvas while held from an outside drag — must not pan from stale (50, 50).
    canvas.dispatchEvent(new MouseEvent('mousemove', { button: 0, buttons: 1, clientX: 400, clientY: 400, bubbles: true }));

    expect(camera.pans).toHaveLength(0);
    expect(callbacks.onHexTap).not.toHaveBeenCalled();
    mh.destroy();
    canvas.remove();
    outside.remove();
  });

  it('resets gesture on window blur so returning after focus loss never triggers a phantom tap', () => {
    const canvas = document.createElement('canvas');
    const camera = makeSpyCamera();
    const callbacks: InputCallbacks = { onHexTap: vi.fn(), onHexLongPress: vi.fn() };
    const mh = new MouseHandler(canvas, camera, callbacks);

    canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, buttons: 1, clientX: 80, clientY: 90 }));
    window.dispatchEvent(new Event('blur'));
    canvas.dispatchEvent(new MouseEvent('mouseup', { button: 0, buttons: 0, clientX: 80, clientY: 90 }));

    expect(callbacks.onHexTap).not.toHaveBeenCalled();
    mh.destroy();
  });

  it('ignores a mousedown started while blocked even if interaction unblocks before mouseup, and resets on visibilitychange hidden', () => {
    const canvas = document.createElement('canvas');
    const camera = makeSpyCamera();
    const callbacks: InputCallbacks = { onHexTap: vi.fn(), onHexLongPress: vi.fn() };
    let allowed = false;
    const mh = new MouseHandler(canvas, camera, callbacks, { canInteract: () => allowed });

    canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, buttons: 1, clientX: 80, clientY: 90 }));
    allowed = true;
    canvas.dispatchEvent(new MouseEvent('mouseup', { button: 0, buttons: 0, clientX: 80, clientY: 90 }));
    expect(callbacks.onHexTap).not.toHaveBeenCalled();

    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, buttons: 1, clientX: 40, clientY: 50 }));
      document.dispatchEvent(new Event('visibilitychange'));
      canvas.dispatchEvent(new MouseEvent('mouseup', { button: 0, buttons: 0, clientX: 40, clientY: 50 }));
      expect(callbacks.onHexTap).not.toHaveBeenCalled();
    } finally {
      hiddenSpy.mockRestore();
      mh.destroy();
    }
  });

  it('ignores wheel zoom while blocked and aborts an active drag if canInteract turns false mid-drag', () => {
    const canvas = document.createElement('canvas');
    const camera = makeSpyCamera();
    const callbacks: InputCallbacks = { onHexTap: vi.fn(), onHexLongPress: vi.fn() };
    let allowed = false;
    const mh = new MouseHandler(canvas, camera, callbacks, { canInteract: () => allowed });

    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 50, clientY: 50, cancelable: true }));
    expect(camera.smoothZoom).not.toHaveBeenCalled();

    allowed = true;
    canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, buttons: 1, clientX: 100, clientY: 100 }));
    allowed = false;
    canvas.dispatchEvent(new MouseEvent('mousemove', { button: 0, buttons: 1, clientX: 140, clientY: 100 }));
    allowed = true;
    canvas.dispatchEvent(new MouseEvent('mousemove', { button: 0, buttons: 1, clientX: 160, clientY: 100 }));
    canvas.dispatchEvent(new MouseEvent('mouseup', { button: 0, buttons: 0, clientX: 160, clientY: 100 }));

    expect(camera.pans).toHaveLength(0);
    expect(callbacks.onHexTap).not.toHaveBeenCalled();
    mh.destroy();
  });
});
