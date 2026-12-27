import { hexToPixel, pixelToHex } from '@/kernel/hex-utils';
import type { HexCoord } from '@/kernel/hex';
import { clamp } from '@/kernel/compare';

type CameraListener = () => void;
const DEFAULT_MIN_ZOOM = 0.3;

/**
 * Every camera field that affects pixels is an accessor: a write from anywhere (input handlers,
 * controllers, tests) publishes a change, so no caller has to remember to wake the renderer (#1439).
 * Compound operations (pan, centerOn, setZoom, inertia) write privately and publish once.
 */
export class Camera {
  private _x = 0;
  private _y = 0;
  private _zoom = 1;
  private _targetZoom = 1;
  private _minZoom = DEFAULT_MIN_ZOOM;
  private _maxZoom = 3;
  private _width = 0;
  private _height = 0;
  private _vx = 0;
  private _vy = 0;
  hexSize = 32;
  friction = 0.9;
  private listeners = new Set<CameraListener>();

  get x(): number { return this._x; }
  set x(value: number) { this.commit(() => { this._x = value; }); }
  get y(): number { return this._y; }
  set y(value: number) { this.commit(() => { this._y = value; }); }
  get zoom(): number { return this._zoom; }
  set zoom(value: number) { this.commit(() => { this._zoom = value; }); }
  get targetZoom(): number { return this._targetZoom; }
  set targetZoom(value: number) { this.commit(() => { this._targetZoom = value; }); }
  get minZoom(): number { return this._minZoom; }
  set minZoom(value: number) { this.commit(() => { this._minZoom = value; }); }
  get maxZoom(): number { return this._maxZoom; }
  set maxZoom(value: number) { this.commit(() => { this._maxZoom = value; }); }
  get width(): number { return this._width; }
  set width(value: number) { this.commit(() => { this._width = value; }); }
  get height(): number { return this._height; }
  set height(value: number) { this.commit(() => { this._height = value; }); }
  /** Fling velocity (px/frame); written by the touch handler, decayed by applyInertia. */
  get vx(): number { return this._vx; }
  set vx(value: number) { this.commit(() => { this._vx = value; }); }
  get vy(): number { return this._vy; }
  set vy(value: number) { this.commit(() => { this._vy = value; }); }

  /** Subscribe to any change of position, zoom, viewport, bounds or velocity. Returns the unsubscribe. */
  onChange(listener: CameraListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** True while fling velocity still has frames left to advance. */
  isMoving(): boolean {
    return this._vx !== 0 || this._vy !== 0;
  }

  /** Run a mutation and publish once, only if some field actually changed. */
  private commit(mutate: () => void): void {
    const before = [this._x, this._y, this._zoom, this._targetZoom, this._minZoom, this._maxZoom,
      this._width, this._height, this._vx, this._vy];
    mutate();
    const after = [this._x, this._y, this._zoom, this._targetZoom, this._minZoom, this._maxZoom,
      this._width, this._height, this._vx, this._vy];
    if (before.some((value, i) => !Object.is(value, after[i]))) {
      for (const listener of [...this.listeners]) {
        if (!this.listeners.has(listener)) continue;
        listener();
      }
    }
  }

  /**
   * Resize the viewport around its centre (#1692): the world point in the middle of the screen stays
   * in the middle. Keeping the top-left corner fixed instead pushed the player's view off to one side
   * whenever a phone was rotated or a window resized. The first sizing (from 0) only sets the size.
   */
  setViewport(width: number, height: number): void {
    this.commit(() => {
      if (this._width > 0 && this._height > 0) {
        this._x += (this._width - width) / (2 * this._zoom);
        this._y += (this._height - height) / (2 * this._zoom);
      }
      this._width = width;
      this._height = height;
    });
  }

  centerOn(coord: HexCoord): void {
    const pixel = hexToPixel(coord, this.hexSize);
    this.commit(() => {
      this._x = pixel.x - this._width / (2 * this._zoom);
      this._y = pixel.y - this._height / (2 * this._zoom);
      this._vx = 0;
      this._vy = 0;
    });
  }

  /** Frame a selected unit and a destination in the canvas space below the HUD. */
  frameHexPair(from: HexCoord, to: HexCoord, topInset: number): void {
    const height = this._height - topInset;
    if (this._width <= 0 || height <= 0) return;
    const start = hexToPixel(from, this.hexSize);
    const end = hexToPixel(to, this.hexSize);
    const padding = 2 * this.hexSize;
    const fit = Math.min(
      this._width / (Math.abs(end.x - start.x) + padding),
      height / (Math.abs(end.y - start.y) + padding),
    );
    this.commit(() => {
      this._zoom = Math.max(this._minZoom, Math.min(this._zoom, fit));
      this._targetZoom = this._zoom;
      this._x = (start.x + end.x - this._width / this._zoom) / 2;
      this._y = (start.y + end.y - (this._height + topInset) / this._zoom) / 2;
      this._vx = 0;
      this._vy = 0;
    });
  }

  pan(dx: number, dy: number): void {
    this.commit(() => {
      this._x -= dx / this._zoom;
      this._y -= dy / this._zoom;
    });
  }

  setZoom(zoom: number, centerX: number, centerY: number): void {
    if (!Number.isFinite(zoom) || !Number.isFinite(centerX) || !Number.isFinite(centerY) || this._zoom <= 0) {
      return;
    }
    this.commit(() => {
      const oldZoom = this._zoom;
      this._zoom = clamp(zoom, this._minZoom, this._maxZoom);
      this._targetZoom = this._zoom;

      // Zoom toward the center point
      const factor = 1 - oldZoom / this._zoom;
      this._x += (centerX / oldZoom) * factor;
      this._y += (centerY / oldZoom) * factor;
    });
  }

  smoothZoom(delta: number, centerX: number, centerY: number): void {
    const factor = delta > 0 ? 0.9 : 1.1;
    this.setZoom(this._zoom * factor, centerX, centerY);
  }

  applyInertia(): void {
    this.commit(() => {
      if (Math.abs(this._vx) > 0.1 || Math.abs(this._vy) > 0.1) {
        this._x -= this._vx / this._zoom;
        this._y -= this._vy / this._zoom;
        this._vx *= this.friction;
        this._vy *= this.friction;
      } else {
        this._vx = 0;
        this._vy = 0;
      }
    });
  }

  screenToWorld(sx: number, sy: number): { x: number; y: number } {
    return {
      x: sx / this.zoom + this.x,
      y: sy / this.zoom + this.y,
    };
  }

  worldToScreen(wx: number, wy: number): { x: number; y: number } {
    return {
      x: (wx - this.x) * this.zoom,
      y: (wy - this.y) * this.zoom,
    };
  }

  screenToHex(sx: number, sy: number): HexCoord {
    const world = this.screenToWorld(sx, sy);
    return pixelToHex(world.x, world.y, this.hexSize);
  }

  /**
   * Compute minZoom so that the visible world width never exceeds the map's
   * pixel span. This prevents getHorizontalWrapRenderCoords from rendering the
   * map more than once side-by-side when the player zooms all the way out.
   * Omit the span to restore the normal zoom floor for a non-wrapping map.
   *
   * `mapWidthPx` should equal hexToPixel({q: map.width, r:0}, hexSize).x,
   * which is the same value used as `wrapSpan` in wrap-rendering.ts.
   */
  setMinZoomForMap(mapWidthPx?: number): void {
    if (mapWidthPx !== undefined && (mapWidthPx <= 0 || this._width <= 0)) return;
    this.commit(() => {
      this._minZoom = mapWidthPx === undefined ? DEFAULT_MIN_ZOOM : this._width / mapWidthPx;
      if (this._zoom < this._minZoom) {
        this._zoom = this._minZoom;
        this._targetZoom = this._minZoom;
      }
    });
  }

  isHexVisible(coord: HexCoord): boolean {
    const pixel = hexToPixel(coord, this.hexSize);
    const screen = this.worldToScreen(pixel.x, pixel.y);
    const margin = this.hexSize * this.zoom * 2;
    return (
      screen.x > -margin &&
      screen.x < this.width + margin &&
      screen.y > -margin &&
      screen.y < this.height + margin
    );
  }
}
