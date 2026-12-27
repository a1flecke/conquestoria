import { notifyCanvasAssetReady } from '@/adapters/renderer/canvas-asset-ready';
import { loadStaticSvgImage } from '@/adapters/renderer/static-svg-image';

export interface StaticImageSlot {
  /** Loads the art once and announces it; callers share a load in flight, and a failed load can be retried. */
  readonly preload: () => Promise<void>;
  /** The loaded image, or null while loading, after a failure, or where there is no Image API. */
  readonly get: () => HTMLImageElement | null;
}

/** One faction-neutral catalog SVG held for the canvas. */
export function createStaticImageSlot(svg: string): StaticImageSlot {
  let image: HTMLImageElement | null = null;
  let pending: Promise<void> | null = null;
  return {
    preload: () => {
      if (image) return Promise.resolve();
      pending ??= loadStaticSvgImage(svg).then(loaded => {
        image = loaded;
        notifyCanvasAssetReady();
      }).finally(() => { pending = null; });
      return pending;
    },
    get: () => image,
  };
}
