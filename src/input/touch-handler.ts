import { requireIndex } from '@/systems/record-entry';
import { Camera } from '@/app/view-models/camera';
import type { InputCallbacks } from '@/app/ports';

export type { InputCallbacks } from '@/app/ports';

/**
 * How long a still touch must be held to be a long press. One threshold, measured in event time: a touch released
 * before it is a tap, however slowly, and one released after it is a long press even if a busy main thread ran the
 * timer late. The timer only lets a held finger see the long press before lifting.
 */
export const LONG_PRESS_MS = 500;

export class TouchHandler {
  private camera: Camera;
  private callbacks: InputCallbacks;
  private canvas: HTMLCanvasElement;

  private lastTouchDistance = 0;
  private lastTouchCenter = { x: 0, y: 0 };
  private touchStartPos = { x: 0, y: 0 };
  private touchStartTime = 0;
  private longPressTimer: number | null = null;
  private isPanning = false;
  private tapCandidate = false;
  private _isPinching = false;
  private pinchListeners = new Set<() => void>();
  get isPinching(): boolean { return this._isPinching; }

  /** Subscribe to pinch start/end; the sprite overlay's LOD/pool behaviour depends on it. */
  onPinchChange(listener: () => void): () => void {
    this.pinchListeners.add(listener);
    return () => { this.pinchListeners.delete(listener); };
  }

  private setPinching(value: boolean): void {
    if (this._isPinching === value) return;
    this._isPinching = value;
    for (const listener of [...this.pinchListeners]) listener();
  }

  constructor(canvas: HTMLCanvasElement, camera: Camera, callbacks: InputCallbacks) {
    this.canvas = canvas;
    this.camera = camera;
    this.callbacks = callbacks;

    canvas.addEventListener('touchstart', this.onTouchStart, { passive: false });
    canvas.addEventListener('touchmove', this.onTouchMove, { passive: false });
    canvas.addEventListener('touchend', this.onTouchEnd, { passive: false });
    canvas.addEventListener('touchcancel', this.onTouchCancel, { passive: false });
  }

  destroy(): void {
    this.canvas.removeEventListener('touchstart', this.onTouchStart);
    this.canvas.removeEventListener('touchmove', this.onTouchMove);
    this.canvas.removeEventListener('touchend', this.onTouchEnd);
    this.canvas.removeEventListener('touchcancel', this.onTouchCancel);
    this.clearLongPress();
  }

  private onTouchStart = (e: TouchEvent): void => {
    e.preventDefault();

    if (e.touches.length === 1) {
      const touch = requireIndex(e.touches, 0);
      this.touchStartTime = e.timeStamp;
      this.touchStartPos = { x: touch.clientX, y: touch.clientY };
      this.lastTouchCenter = { x: touch.clientX, y: touch.clientY };
      this.isPanning = false;
      this.tapCandidate = true;

      // Start long press timer
      this.longPressTimer = window.setTimeout(() => {
        if (!this.isPanning) {
          this.tapCandidate = false;
          const coord = this.camera.screenToHex(touch.clientX, touch.clientY);
          this.callbacks.onHexLongPress(coord);
        }
      }, LONG_PRESS_MS);
    }

    if (e.touches.length === 2) {
      this.setPinching(true);
      this.tapCandidate = false;
      this.clearLongPress();
      const dx = requireIndex(e.touches, 0).clientX - requireIndex(e.touches, 1).clientX;
      const dy = requireIndex(e.touches, 0).clientY - requireIndex(e.touches, 1).clientY;
      this.lastTouchDistance = Math.sqrt(dx * dx + dy * dy);
      this.lastTouchCenter = {
        x: (requireIndex(e.touches, 0).clientX + requireIndex(e.touches, 1).clientX) / 2,
        y: (requireIndex(e.touches, 0).clientY + requireIndex(e.touches, 1).clientY) / 2,
      };
    }
  };

  private onTouchMove = (e: TouchEvent): void => {
    e.preventDefault();

    if (e.touches.length === 1) {
      const touch = requireIndex(e.touches, 0);
      const dx = touch.clientX - this.lastTouchCenter.x;
      const dy = touch.clientY - this.lastTouchCenter.y;
      const totalDx = touch.clientX - this.touchStartPos.x;
      const totalDy = touch.clientY - this.touchStartPos.y;

      if (Math.abs(totalDx) > 5 || Math.abs(totalDy) > 5) {
        this.isPanning = true;
        this.tapCandidate = false;
        this.clearLongPress();
      }

      this.camera.pan(dx, dy);
      this.camera.vx = dx;
      this.camera.vy = dy;
      this.lastTouchCenter = { x: touch.clientX, y: touch.clientY };
    }

    if (e.touches.length === 2) {
      // Pinch zoom
      const dx = requireIndex(e.touches, 0).clientX - requireIndex(e.touches, 1).clientX;
      const dy = requireIndex(e.touches, 0).clientY - requireIndex(e.touches, 1).clientY;
      const distance = Math.sqrt(dx * dx + dy * dy);

      if (this.lastTouchDistance > 0) {
        const scale = distance / this.lastTouchDistance;
        const centerX = (requireIndex(e.touches, 0).clientX + requireIndex(e.touches, 1).clientX) / 2;
        const centerY = (requireIndex(e.touches, 0).clientY + requireIndex(e.touches, 1).clientY) / 2;
        this.camera.setZoom(this.camera.zoom * scale, centerX, centerY);
      }

      this.lastTouchDistance = distance;

      // Pan with two fingers
      const center = {
        x: (requireIndex(e.touches, 0).clientX + requireIndex(e.touches, 1).clientX) / 2,
        y: (requireIndex(e.touches, 0).clientY + requireIndex(e.touches, 1).clientY) / 2,
      };
      this.camera.pan(center.x - this.lastTouchCenter.x, center.y - this.lastTouchCenter.y);
      this.lastTouchCenter = center;
    }
  };

  private onTouchEnd = (e: TouchEvent): void => {
    e.preventDefault();
    this.clearLongPress();
    this.setPinching(e.touches.length >= 2);

    // Still a candidate: the long-press timer has not run. The gesture's own timestamps decide what it was.
    if (this.tapCandidate && e.changedTouches.length === 1 && !this.isPanning) {
      const held = e.timeStamp - this.touchStartTime;
      if (held < LONG_PRESS_MS) {
        const touch = requireIndex(e.changedTouches, 0);
        this.callbacks.onHexTap(this.camera.screenToHex(touch.clientX, touch.clientY));
      } else {
        this.callbacks.onHexLongPress(this.camera.screenToHex(this.touchStartPos.x, this.touchStartPos.y));
      }
    }

    this.tapCandidate = false;
    this.lastTouchDistance = 0;
    this.rebaseAfterMultiTouch(e.touches);
  };

  private onTouchCancel = (e: TouchEvent): void => {
    e.preventDefault();
    this.clearLongPress();
    this.tapCandidate = false;
    this.isPanning = false;
    this.setPinching(e.touches.length >= 2);
    this.lastTouchDistance = 0;
    this.rebaseAfterMultiTouch(e.touches);
  };

  /**
   * When a multi-touch gesture drops to one surviving finger (2->1), the stored `lastTouchCenter`
   * is still the two-finger midpoint. Measuring the next single-finger move against it would jump
   * the camera by half the pinch span and seed that jump into fling velocity. Re-anchor the pan
   * origin to the finger the user still has down, and drop stale fling so the pinch cannot launch
   * the camera. Single-finger gestures end with zero touches, so their momentum fling is preserved.
   */
  private rebaseAfterMultiTouch(touches: TouchList): void {
    if (touches.length !== 1) return;
    const remaining = requireIndex(touches, 0);
    this.touchStartPos = { x: remaining.clientX, y: remaining.clientY };
    this.lastTouchCenter = { x: remaining.clientX, y: remaining.clientY };
    this.camera.vx = 0;
    this.camera.vy = 0;
  }

  private clearLongPress(): void {
    if (this.longPressTimer !== null) {
      clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
  }
}
