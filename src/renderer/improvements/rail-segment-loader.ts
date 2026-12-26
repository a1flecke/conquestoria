import { loadStaticSvgImage } from '@/renderer/static-svg-image';
import { notifyCanvasAssetReady } from '@/renderer/canvas-asset-ready';
import { getRailSegmentSvg } from './rail-segment-marker';

let cachedImage: HTMLImageElement | null = null;
let pendingLoad: Promise<void> | null = null;

export function preloadRailSegment(): Promise<void> {
  if (cachedImage) return Promise.resolve();
  if (pendingLoad) return pendingLoad;
  const load = loadStaticSvgImage(getRailSegmentSvg()).then(img => {
    cachedImage = img;
    notifyCanvasAssetReady();
  }).finally(() => {
    if (pendingLoad === load) pendingLoad = null;
  });
  pendingLoad = load;
  return load;
}

export function getRailSegmentImage(): HTMLImageElement | null {
  return cachedImage;
}
