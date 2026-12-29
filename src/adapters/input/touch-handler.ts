import { requireIndex } from '@/kernel/record-entry';
import { Camera } from '@/application/view-models/camera';
import type { InputCallbacks } from '@/application/ports';

export type { InputCallbacks } from '@/application/ports';

/**
 * How long a still touch must be held to be a long press. One threshold, measured in event time: a touch released
 * before it is a tap, however slowly, and one released after it is a long press even if a busy main thread ran the
 * timer late. The timer only lets a held finger see the long press before lifting.
 */
export const LONG_PRESS_MS = 500;

interface TouchPoint {
  readonly x: number;
  readonly y: number;
}

type TouchGestureState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'tap-candidate';
      readonly startPos: TouchPoint;
      readonly lastPos: TouchPoint;
      readonly startTime: number;
      readonly timerId: number;
    }
  | { readonly kind: 'panning'; readonly lastPos: TouchPoint }
  | { readonly kind: 'long-pressed'; readonly lastPos: TouchPoint }
  | { readonly kind: 'pinching'; readonly lastDistance: number; readonly lastCenter: TouchPoint };

const IDLE_TOUCH_GESTURE: TouchGestureState = { kind: 'idle' };

function pinchMetrics(touches: TouchList): { readonly distance: number; readonly center: TouchPoint } {
  const first = requireIndex(touches, 0);
  const second = requireIndex(touches, 1);
  const dx = first.clientX - second.clientX;
  const dy = first.clientY - second.clientY;
  return {
    distance: Math.sqrt(dx * dx + dy * dy),
    center: {
      x: (first.clientX + second.clientX) / 2,
      y: (first.clientY + second.clientY) / 2,
    },
  };
}

export class TouchHandler {
  private camera: Camera;
  private callbacks: InputCallbacks;
  private canvas: HTMLCanvasElement;
  private canInteract: () => boolean;
  private windowTarget: Window | null;
  private documentTarget: Document;

  private gesture: TouchGestureState = IDLE_TOUCH_GESTURE;
  private pinchListeners = new Set<() => void>();
  get isPinching(): boolean { return this.gesture.kind === 'pinching'; }

  /** Subscribe to pinch start/end; the sprite overlay's LOD/pool behaviour depends on it. */
  onPinchChange(listener: () => void): () => void {
    this.pinchListeners.add(listener);
    return () => { this.pinchListeners.delete(listener); };
  }

  private transition(next: TouchGestureState): void {
    const previous = this.gesture;
    if (previous.kind === 'tap-candidate') {
      clearTimeout(previous.timerId);
    }
    this.gesture = next;
    if ((previous.kind === 'pinching') !== (next.kind === 'pinching')) {
      for (const listener of [...this.pinchListeners]) {
        if (!this.pinchListeners.has(listener)) continue;
        listener();
      }
    }
  }

  constructor(
    canvas: HTMLCanvasElement,
    camera: Camera,
    callbacks: InputCallbacks,
    options: { canInteract?: () => boolean } = {},
  ) {
    this.canvas = canvas;
    this.camera = camera;
    this.callbacks = callbacks;
    this.canInteract = options.canInteract ?? (() => true);
    this.documentTarget = canvas.ownerDocument;
    this.windowTarget = this.documentTarget.defaultView ?? (typeof window !== 'undefined' ? window : null);

    canvas.addEventListener('touchstart', this.onTouchStart, { passive: false });
    canvas.addEventListener('touchmove', this.onTouchMove, { passive: false });
    canvas.addEventListener('touchend', this.onTouchEnd, { passive: false });
    canvas.addEventListener('touchcancel', this.onTouchCancel, { passive: false });
    this.windowTarget?.addEventListener('blur', this.onWindowBlur);
    this.documentTarget.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  destroy(): void {
    this.canvas.removeEventListener('touchstart', this.onTouchStart);
    this.canvas.removeEventListener('touchmove', this.onTouchMove);
    this.canvas.removeEventListener('touchend', this.onTouchEnd);
    this.canvas.removeEventListener('touchcancel', this.onTouchCancel);
    this.windowTarget?.removeEventListener('blur', this.onWindowBlur);
    this.documentTarget.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.transition(IDLE_TOUCH_GESTURE);
    this.pinchListeners.clear();
  }

  private onWindowBlur = (): void => {
    this.transition(IDLE_TOUCH_GESTURE);
  };

  private onVisibilityChange = (): void => {
    if (this.documentTarget.visibilityState === 'hidden') {
      this.transition(IDLE_TOUCH_GESTURE);
    }
  };

  private onTouchStart = (e: TouchEvent): void => {
    if (!this.canInteract()) {
      this.transition(IDLE_TOUCH_GESTURE);
      return;
    }
    e.preventDefault();

    if (e.touches.length === 1) {
      const touch = requireIndex(e.touches, 0);
      const startPos: TouchPoint = { x: touch.clientX, y: touch.clientY };
      const timerId = window.setTimeout(() => {
        if (this.gesture.kind !== 'tap-candidate' || this.gesture.timerId !== timerId) return;
        const { startPos: heldStart, lastPos } = this.gesture;
        this.transition({ kind: 'long-pressed', lastPos });
        if (!this.canInteract()) return;
        const coord = this.camera.screenToHex(heldStart.x, heldStart.y);
        this.callbacks.onHexLongPress(coord);
      }, LONG_PRESS_MS);
      this.transition({
        kind: 'tap-candidate',
        startPos,
        lastPos: startPos,
        startTime: e.timeStamp,
        timerId,
      });
      return;
    }

    if (e.touches.length >= 2) {
      const { distance, center } = pinchMetrics(e.touches);
      this.transition({ kind: 'pinching', lastDistance: distance, lastCenter: center });
    }
  };

  private onTouchMove = (e: TouchEvent): void => {
    if (!this.canInteract()) {
      this.transition(IDLE_TOUCH_GESTURE);
      return;
    }
    e.preventDefault();

    if (e.touches.length === 1) {
      const touch = requireIndex(e.touches, 0);
      const pos: TouchPoint = { x: touch.clientX, y: touch.clientY };
      if (this.gesture.kind === 'idle' || this.gesture.kind === 'pinching') return;
      const dx = pos.x - this.gesture.lastPos.x;
      const dy = pos.y - this.gesture.lastPos.y;

      if (this.gesture.kind === 'tap-candidate') {
        const totalDx = pos.x - this.gesture.startPos.x;
        const totalDy = pos.y - this.gesture.startPos.y;
        if (Math.abs(totalDx) > 5 || Math.abs(totalDy) > 5) {
          this.transition({ kind: 'panning', lastPos: pos });
        } else {
          // Stay in tap-candidate without re-arming or canceling the active long-press timer.
          this.gesture = { ...this.gesture, lastPos: pos };
        }
      } else {
        this.gesture = { ...this.gesture, lastPos: pos };
      }

      this.camera.pan(dx, dy);
      this.camera.vx = dx;
      this.camera.vy = dy;
      return;
    }

    if (e.touches.length >= 2 && this.gesture.kind === 'pinching') {
      const { distance, center } = pinchMetrics(e.touches);

      if (this.gesture.lastDistance > 0 && distance > 0) {
        const scale = distance / this.gesture.lastDistance;
        this.camera.setZoom(this.camera.zoom * scale, center.x, center.y);
      }

      this.camera.pan(center.x - this.gesture.lastCenter.x, center.y - this.gesture.lastCenter.y);
      this.gesture = { kind: 'pinching', lastDistance: distance, lastCenter: center };
    }
  };

  private onTouchEnd = (e: TouchEvent): void => {
    e.preventDefault();
    const previous = this.gesture;
    this.settleRemainingTouches(e.touches);
    if (!this.canInteract()) return;

    // Still a candidate: the long-press timer has not run. The gesture's own timestamps decide what it was.
    if (previous.kind === 'tap-candidate' && e.touches.length === 0 && e.changedTouches.length === 1) {
      const held = e.timeStamp - previous.startTime;
      if (held < LONG_PRESS_MS) {
        const touch = requireIndex(e.changedTouches, 0);
        this.callbacks.onHexTap(this.camera.screenToHex(touch.clientX, touch.clientY));
      } else {
        this.callbacks.onHexLongPress(this.camera.screenToHex(previous.startPos.x, previous.startPos.y));
      }
    }
  };

  private onTouchCancel = (e: TouchEvent): void => {
    e.preventDefault();
    this.settleRemainingTouches(e.touches);
  };

  /**
   * Transitions to the gesture matching the surviving fingers after a touchend or touchcancel.
   * When a multi-touch gesture drops to one surviving finger (2->1), the stored `lastCenter`
   * is still the two-finger midpoint. Measuring the next single-finger move against it would jump
   * the camera by half the pinch span and seed that jump into fling velocity. Re-anchor the pan
   * origin to the finger the user still has down, and drop stale fling so the pinch cannot launch
   * the camera. Single-finger gestures end with zero touches, so their momentum fling is preserved.
   */
  private settleRemainingTouches(touches: TouchList): void {
    if (touches.length >= 2) {
      const { distance, center } = pinchMetrics(touches);
      this.transition({ kind: 'pinching', lastDistance: distance, lastCenter: center });
      return;
    }
    if (touches.length === 1) {
      const remaining = requireIndex(touches, 0);
      this.camera.vx = 0;
      this.camera.vy = 0;
      this.transition({ kind: 'panning', lastPos: { x: remaining.clientX, y: remaining.clientY } });
      return;
    }
    this.transition(IDLE_TOUCH_GESTURE);
  }
}
