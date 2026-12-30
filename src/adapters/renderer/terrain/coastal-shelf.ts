import type { TerrainTransitionEdge } from '@/application/view-models/tile-presentation';
import { HEX_CORNERS_POINTY } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';

const SAND = { shelf: 'rgba(145, 193, 165, 0.43)', lip: 'rgba(191, 168, 117, 0.68)' };
const MARSH = { shelf: 'rgba(117, 164, 133, 0.44)', lip: 'rgba(114, 130, 77, 0.66)' };
const LIP_MIN_RADIUS = 18;
const MAX_GEOMETRIES = 64;

type ShelfBand = { path: Path2D; color: string; lip: boolean };
const shelfGeometry = new Map<number, ShelfBand[]>();

function traceBand(path: Path2D, corner: number, variant: number, depth: number, allEdges: number): void {
  const a = requireIndex(HEX_CORNERS_POINTY, corner);
  const b = requireIndex(HEX_CORNERS_POINTY, (corner + 1) % 6);
  const fromInset = allEdges & (1 << ((corner + 5) % 6)) ? 1 - depth * 0.72 : 1;
  const toInset = allEdges & (1 << ((corner + 1) % 6)) ? 1 - depth * 0.72 : 1;
  const bend = 0.36 + ((variant + corner) % 4) * 0.09;
  const inner = 1 - depth;
  const mx = a.dx + (b.dx - a.dx) * bend;
  const my = a.dy + (b.dy - a.dy) * bend;
  path.moveTo(a.dx, a.dy);
  path.lineTo(b.dx, b.dy);
  path.lineTo(b.dx * toInset, b.dy * toInset);
  path.bezierCurveTo(
    b.dx * (1 - depth * 0.85), b.dy * (1 - depth * 0.85),
    (mx + (b.dx - mx) * 0.42) * inner, (my + (b.dy - my) * 0.42) * inner,
    mx * inner, my * inner,
  );
  path.bezierCurveTo(
    (mx + (a.dx - mx) * 0.43) * inner, (my + (a.dy - my) * 0.43) * inner,
    a.dx * (1 - depth * 0.77), a.dy * (1 - depth * 0.77), a.dx * fromInset, a.dy * fromInset,
  );
  path.closePath();
}

function shelfKey(edges: readonly TerrainTransitionEdge[], variant: number): number {
  let sandMask = 0;
  let marshMask = 0;
  for (const { corner, kind } of edges) {
    if (kind === 'marsh') marshMask |= 1 << corner;
    else sandMask |= 1 << corner;
  }
  // These normalized paths hold no coordinates, campaign or viewer data.
  return (variant << 12) | (marshMask << 6) | sandMask;
}

function getShelfGeometry(key: number): readonly ShelfBand[] {
  const cached = shelfGeometry.get(key);
  if (cached) return cached;
  const sandMask = key & 63;
  const marshMask = (key >> 6) & 63;
  const variant = key >> 12;
  const bands: ShelfBand[] = [];
  for (const [mask, palette] of [[sandMask, SAND], [marshMask, MARSH]] as const) {
    if (mask === 0) continue;
    const shelf = new Path2D();
    const lip = new Path2D();
    for (let corner = 0; corner < 6; corner++) {
      if ((mask & (1 << corner)) === 0) continue;
      traceBand(shelf, corner, variant, 0.31, sandMask | marshMask);
      traceBand(lip, corner, variant, 0.091, sandMask | marshMask);
    }
    bands.push({ path: shelf, color: palette.shelf, lip: false }, { path: lip, color: palette.lip, lip: true });
  }
  if (shelfGeometry.size >= MAX_GEOMETRIES) {
    const oldest = shelfGeometry.keys().next();
    if (!oldest.done) shelfGeometry.delete(oldest.value);
  }
  shelfGeometry.set(key, bands);
  return bands;
}

/** Paint known shores at every atlas tier, including the flat terrain fallback. */
export function drawCoastalShelf(
  ctx: CanvasRenderingContext2D,
  edges: readonly TerrainTransitionEdge[],
  cx: number,
  cy: number,
  size: number,
  variant: number,
): void {
  ctx.save();
  ctx.transform(size, 0, 0, size, cx, cy);
  for (const { path, color, lip } of getShelfGeometry(shelfKey(edges, variant))) {
    if (lip && size < LIP_MIN_RADIUS) continue;
    ctx.fillStyle = color;
    ctx.fill(path);
  }
  ctx.restore();
}
