import { requireIndex } from '@/kernel/record-entry';
import { getVisibility, type VisibilityMap } from '@/domain/visibility';
import { hexToPixel, HEX_CORNERS_POINTY } from '@/kernel/hex-utils';
import { Camera } from '@/application/view-models/camera';
import { collectVisibleMapTiles, type VisibleMapTile } from './wrap-rendering';

export function drawFogOfWar(
  ctx: CanvasRenderingContext2D,
  visibility: VisibilityMap,
  mapWidth: number,
  mapHeight: number,
  camera: Camera,
  wrapsHorizontally: boolean = false,
  visibleTiles: readonly VisibleMapTile[] = collectVisibleMapTiles(
    { width: mapWidth, height: mapHeight, wrapsHorizontally }, camera,
  ),
): void {
  const size = camera.hexSize;
  const scaledSize = size * camera.zoom;

  for (const { coord, copies } of visibleTiles) {
    const vis = getVisibility(visibility, coord);
    if (vis === 'visible') continue;

    for (const copy of copies) {
      const pixel = hexToPixel(copy, size);
      const screen = camera.worldToScreen(pixel.x, pixel.y);
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const corner = requireIndex(HEX_CORNERS_POINTY, i);
        const x = screen.x + corner.dx * scaledSize;
        const y = screen.y + corner.dy * scaledSize;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fillStyle = vis === 'unexplored' ? 'rgba(15, 15, 25, 0.95)' : 'rgba(15, 15, 25, 0.55)';
      ctx.fill();
    }
  }
}
