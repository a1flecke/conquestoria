// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LONG_PRESS_MS, TouchHandler } from '@/adapters/input/touch-handler';

/**
 * Tap versus long press is decided by the gesture's own timestamps (input-reliability.md, "Touch classification
 * belongs to the event stream"). The long-press timer runs on the wall clock and may run late; it is only how a held
 * finger sees the long press before lifting.
 */

function makeCamera() {
  return {
    zoom: 1, x: 0, y: 0, hexSize: 32, width: 800, height: 600,
    setZoom: () => {}, pan: () => {}, vx: 0, vy: 0,
    screenToHex: (x: number, y: number) => ({ q: x, r: y }),
  } as any;
}

function touchAt(clientX: number, clientY: number): Touch {
  return { clientX, clientY } as Touch;
}

function dispatchTouch(
  canvas: HTMLCanvasElement,
  type: 'touchstart' | 'touchend' | 'touchcancel',
  options: { touches?: Touch[]; changedTouches?: Touch[]; timeStamp: number },
): void {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    touches: { value: options.touches ?? [] },
    changedTouches: { value: options.changedTouches ?? [] },
    timeStamp: { value: options.timeStamp },
  });
  canvas.dispatchEvent(event);
}

describe('TouchHandler tap and long-press timing', () => {
  let canvas: HTMLCanvasElement;
  let handler: TouchHandler;
  const onHexTap = vi.fn();
  const onHexLongPress = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    onHexTap.mockReset();
    onHexLongPress.mockReset();
    canvas = document.createElement('canvas');
    handler = new TouchHandler(canvas, makeCamera(), { onHexTap, onHexLongPress });
  });

  afterEach(() => {
    handler.destroy();
    vi.useRealTimers();
  });

  function press(at: number): Touch {
    const touch = touchAt(40, 60);
    dispatchTouch(canvas, 'touchstart', { touches: [touch], changedTouches: [touch], timeStamp: at });
    return touch;
  }

  function lift(touch: Touch, at: number): void {
    dispatchTouch(canvas, 'touchend', { changedTouches: [touch], timeStamp: at });
  }

  it('a quick tap is one tap, and its long-press timer never fires afterwards', () => {
    lift(press(1_000), 1_080);
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);

    expect(onHexTap).toHaveBeenCalledTimes(1);
    expect(onHexTap).toHaveBeenCalledWith({ q: 40, r: 60 });
    expect(onHexLongPress).not.toHaveBeenCalled();
  });

  it('a slow, deliberate tap still counts: no hold shorter than the long press is dropped', () => {
    // A 400 ms press used to fall between the old 300 ms tap limit and the 500 ms long press and did nothing.
    const touch = press(1_000);
    vi.advanceTimersByTime(400);
    lift(touch, 1_400);

    expect(onHexTap).toHaveBeenCalledTimes(1);
    expect(onHexLongPress).not.toHaveBeenCalled();
  });

  it('a held finger sees the long press when the threshold passes, and lifting adds no tap', () => {
    const touch = press(1_000);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(onHexLongPress).toHaveBeenCalledTimes(1);
    expect(onHexLongPress).toHaveBeenCalledWith({ q: 40, r: 60 });

    lift(touch, 1_000 + LONG_PRESS_MS + 200);
    expect(onHexTap).not.toHaveBeenCalled();
    expect(onHexLongPress).toHaveBeenCalledTimes(1);
  });

  it('a long hold processed before its late timer is still one long press, never a tap or nothing', () => {
    // A busy main thread runs the queued touchend before the overdue timer: the timestamps say it was held.
    lift(press(1_000), 1_000 + LONG_PRESS_MS + 150);
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);

    expect(onHexTap).not.toHaveBeenCalled();
    expect(onHexLongPress).toHaveBeenCalledTimes(1);
    expect(onHexLongPress).toHaveBeenCalledWith({ q: 40, r: 60 });
  });

  it('a short tap processed late, after the wall clock passed the threshold, is still a tap', () => {
    // Main-thread load delays handling, not the gesture: the timer has not run yet and the stamps are 60 ms apart.
    lift(press(1_000), 1_060);
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);

    expect(onHexTap).toHaveBeenCalledTimes(1);
    expect(onHexLongPress).not.toHaveBeenCalled();
  });

  it('touchcancel is cleanup only, before or after the threshold', () => {
    const touch = press(1_000);
    dispatchTouch(canvas, 'touchcancel', { changedTouches: [touch], timeStamp: 1_100 });
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    lift(touch, 1_000 + LONG_PRESS_MS * 2);

    expect(onHexTap).not.toHaveBeenCalled();
    expect(onHexLongPress).not.toHaveBeenCalled();
  });

  it('a second single-finger touchstart cancels the prior long-press timer instead of leaking it', () => {
    const first = touchAt(10, 20);
    const second = touchAt(80, 90);
    dispatchTouch(canvas, 'touchstart', { touches: [first], changedTouches: [first], timeStamp: 1_000 });
    vi.advanceTimersByTime(LONG_PRESS_MS - 100);
    dispatchTouch(canvas, 'touchstart', { touches: [second], changedTouches: [second], timeStamp: 1_400 });
    vi.advanceTimersByTime(150);

    expect(onHexLongPress).not.toHaveBeenCalled();

    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(onHexLongPress).toHaveBeenCalledTimes(1);
    expect(onHexLongPress).toHaveBeenCalledWith({ q: 80, r: 90 });
  });

  it('a 3-finger touchstart cancels an active tap-candidate long-press timer', () => {
    const a = touchAt(10, 20);
    const b = touchAt(30, 40);
    const c = touchAt(50, 60);
    dispatchTouch(canvas, 'touchstart', { touches: [a], changedTouches: [a], timeStamp: 1_000 });
    dispatchTouch(canvas, 'touchstart', { touches: [a, b, c], changedTouches: [b, c], timeStamp: 1_100 });
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);

    expect(onHexLongPress).not.toHaveBeenCalled();
    expect(handler.isPinching).toBe(true);
  });

  it('suppresses tap and long-press callbacks when canInteract returns false, including mid-hold', () => {
    let interactive = false;
    handler.destroy();
    handler = new TouchHandler(canvas, makeCamera(), { onHexTap, onHexLongPress }, { canInteract: () => interactive });

    lift(press(1_000), 1_060);
    expect(onHexTap).not.toHaveBeenCalled();
    expect(onHexLongPress).not.toHaveBeenCalled();

    // Finger starts while interactive, then a blocking overlay opens before the long-press timer fires.
    interactive = true;
    const held = press(2_000);
    vi.advanceTimersByTime(LONG_PRESS_MS - 100);
    interactive = false;
    vi.advanceTimersByTime(200);
    lift(held, 2_000 + LONG_PRESS_MS + 100);

    expect(onHexTap).not.toHaveBeenCalled();
    expect(onHexLongPress).not.toHaveBeenCalled();
  });
});
