import { Camera } from '@/application/view-models/camera';
import type { InputCallbacks } from './touch-handler';

interface MousePoint {
  readonly x: number;
  readonly y: number;
}

type MouseGestureState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'pressed'; readonly downPos: MousePoint; readonly lastPos: MousePoint }
  | { readonly kind: 'dragging'; readonly lastPos: MousePoint };

const IDLE_MOUSE_GESTURE: MouseGestureState = { kind: 'idle' };

export class MouseHandler {
  private camera: Camera;
  private callbacks: InputCallbacks;
  private canvas: HTMLCanvasElement;
  private canInteract: () => boolean;
  private gesture: MouseGestureState = IDLE_MOUSE_GESTURE;

  private windowTarget: Window | null;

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
    this.windowTarget = canvas.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null);

    canvas.addEventListener('mousedown', this.onMouseDown);
    canvas.addEventListener('mousemove', this.onMouseMove);
    canvas.addEventListener('mouseup', this.onMouseUp);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('contextmenu', this.onContextMenu);
    this.windowTarget?.addEventListener('mouseup', this.onWindowMouseUp);
    this.windowTarget?.addEventListener('blur', this.onWindowBlur);
    this.canvas.ownerDocument.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  destroy(): void {
    this.canvas.removeEventListener('mousedown', this.onMouseDown);
    this.canvas.removeEventListener('mousemove', this.onMouseMove);
    this.canvas.removeEventListener('mouseup', this.onMouseUp);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
    this.windowTarget?.removeEventListener('mouseup', this.onWindowMouseUp);
    this.windowTarget?.removeEventListener('blur', this.onWindowBlur);
    this.canvas.ownerDocument.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.gesture = IDLE_MOUSE_GESTURE;
  }

  private onWindowMouseUp = (e: MouseEvent): void => {
    if (e.button !== 0 || e.target === this.canvas) {
      return;
    }
    this.gesture = IDLE_MOUSE_GESTURE;
  };

  private onWindowBlur = (): void => {
    this.gesture = IDLE_MOUSE_GESTURE;
  };

  private onVisibilityChange = (): void => {
    if (this.canvas.ownerDocument.hidden) {
      this.gesture = IDLE_MOUSE_GESTURE;
    }
  };

  private onMouseDown = (e: MouseEvent): void => {
    if (e.button !== 0) {
      return;
    }
    if (!this.canInteract()) {
      this.gesture = IDLE_MOUSE_GESTURE;
      return;
    }
    const pos: MousePoint = { x: e.clientX, y: e.clientY };
    this.gesture = { kind: 'pressed', downPos: pos, lastPos: pos };
  };

  private onMouseMove = (e: MouseEvent): void => {
    if (!(e.buttons & 1) || !this.canInteract()) {
      this.gesture = IDLE_MOUSE_GESTURE;
      return;
    }
    if (this.gesture.kind === 'idle') {
      return;
    }

    const pos: MousePoint = { x: e.clientX, y: e.clientY };
    const dx = pos.x - this.gesture.lastPos.x;
    const dy = pos.y - this.gesture.lastPos.y;

    if (this.gesture.kind === 'pressed') {
      const totalDx = pos.x - this.gesture.downPos.x;
      const totalDy = pos.y - this.gesture.downPos.y;
      this.gesture = Math.abs(totalDx) > 3 || Math.abs(totalDy) > 3
        ? { kind: 'dragging', lastPos: pos }
        : { kind: 'pressed', downPos: this.gesture.downPos, lastPos: pos };
    } else {
      this.gesture = { kind: 'dragging', lastPos: pos };
    }

    this.camera.pan(dx, dy);
  };

  private onMouseUp = (e: MouseEvent): void => {
    if (e.button !== 0) {
      return;
    }
    const previous = this.gesture;
    this.gesture = IDLE_MOUSE_GESTURE;
    if (!this.canInteract()) {
      return;
    }
    if (previous.kind === 'pressed') {
      const coord = this.camera.screenToHex(e.clientX, e.clientY);
      this.callbacks.onHexTap(coord);
    }
  };

  private onWheel = (e: WheelEvent): void => {
    if (!this.canInteract()) {
      return;
    }
    e.preventDefault();
    this.camera.smoothZoom(e.deltaY, e.clientX, e.clientY);
  };

  private onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
    if (!this.canInteract()) {
      return;
    }
    const coord = this.camera.screenToHex(e.clientX, e.clientY);
    this.callbacks.onHexLongPress(coord);
  };
}
