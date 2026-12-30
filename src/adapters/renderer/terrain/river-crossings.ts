import type { Camera } from '@/application/view-models/camera';
import type { GameMap } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, hexToPixel, mapDistance } from '@/kernel/hex-utils';
import { getHorizontalWrapRenderCoords } from '../wrap-rendering';

type River = GameMap['rivers'][number];
type Point = { x: number; y: number };

interface CrossingEdge {
  from: HexCoord;
  to: HexCoord;
  start: Point;
  end: Point;
  controlA: Point;
  controlB: Point;
}

interface RiverLinework {
  wrapWidth: number;
  crossings: readonly CrossingEdge[];
  longRecords: readonly River[];
}

const cachedLinework = new WeakMap<GameMap['rivers'], RiverLinework>();

function crossingEdge(from: HexCoord, to: HexCoord, wrapWidth: number): CrossingEdge {
  // Pair orientation has no flow meaning. Choose the nearest wrapped center in pixel x,
  // which includes the half-column offset between adjacent rows.
  const copies = wrapWidth > 0 ? Math.round((from.q - to.q + (from.r - to.r) / 2) / wrapWidth) : 0;
  const renderTo = { q: to.q + copies * wrapWidth, r: to.r };
  const a = hexToPixel(from, 1);
  const b = hexToPixel(renderTo, 1);
  const x = (a.x + b.x) / 2;
  const y = (a.y + b.y) / 2;
  // Adjacent centers are sqrt(3) apart at unit scale. The shared edge runs half
  // a hex radius in each direction along the perpendicular through their midpoint.
  const dx = (a.y - b.y) / (2 * Math.sqrt(3));
  const dy = (b.x - a.x) / (2 * Math.sqrt(3));
  // Opposite control-point offsets soften the line while keeping both
  // corners and the actual crossing midpoint on the shared edge.
  const variation = Math.abs(from.q + 2 * from.r + to.q + 3 * to.r) % 6;
  const bend = (variation < 3 ? 1 : -1) * (0.035 + (variation % 3) * 0.01);
  const bendX = (b.x - a.x) * bend;
  const bendY = (b.y - a.y) * bend;
  return {
    from, to: renderTo,
    start: { x: x + dx, y: y + dy },
    end: { x: x - dx, y: y - dy },
    controlA: { x: x + dx / 3 + bendX, y: y + dy / 3 + bendY },
    controlB: { x: x - dx / 3 - bendX, y: y - dy / 3 - bendY },
  };
}

/** Geometry depends on the authored river list and wrap width, not the camera or viewer. */
export function riverLinework(map: GameMap): RiverLinework {
  const wrapWidth = map.wrapsHorizontally ? map.width : 0;
  const cached = cachedLinework.get(map.rivers);
  if (cached?.wrapWidth === wrapWidth) return cached;

  const crossings: CrossingEdge[] = [];
  const longRecords: River[] = [];
  const seen = new Set<string>();
  for (const record of map.rivers) {
    if (mapDistance(map, record.from, record.to) !== 1) {
      longRecords.push(record);
      continue;
    }
    const reversed = record.from.q > record.to.q ||
      (record.from.q === record.to.q && record.from.r > record.to.r);
    const from = reversed ? record.to : record.from;
    const to = reversed ? record.from : record.to;
    const key = `${hexKey(from)}:${hexKey(to)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    crossings.push(crossingEdge(from, to, wrapWidth));
  }

  const linework = { wrapWidth, crossings, longRecords };
  cachedLinework.set(map.rivers, linework);
  return linework;
}

const STROKES = [
  { color: 'rgba(37, 56, 44, 0.53)', width: 6.2 },
  { color: 'rgba(118, 170, 157, 0.76)', width: 4.9 },
  { color: '#437b8c', width: 3.8 },
] as const;

export function drawCrossingEdges(
  ctx: CanvasRenderingContext2D,
  camera: Camera,
  linework: RiverLinework,
  isCharted: (coord: HexCoord) => boolean,
): void {
  const { crossings, wrapWidth } = linework;
  if (crossings.length === 0) return;

  let hasPath = false;
  const size = camera.hexSize;
  for (const edge of crossings) {
    const copies = wrapWidth > 0
      ? getHorizontalWrapRenderCoords(edge.from, wrapWidth, camera)
      : [edge.from];
    let charted: boolean | undefined;
    for (const from of copies) {
      const offset = from.q - edge.from.q;
      const to = offset ? { q: edge.to.q + offset, r: edge.to.r } : edge.to;
      if (!camera.isHexVisible(from) && !camera.isHexVisible(to)) continue;
      charted ??= isCharted(edge.from) && isCharted(edge.to);
      if (!charted) break;

      if (!hasPath) ctx.beginPath();
      hasPath = true;
      const shift = Math.sqrt(3) * offset;
      const start = camera.worldToScreen((edge.start.x + shift) * size, edge.start.y * size);
      const end = camera.worldToScreen((edge.end.x + shift) * size, edge.end.y * size);
      const a = camera.worldToScreen((edge.controlA.x + shift) * size, edge.controlA.y * size);
      const b = camera.worldToScreen((edge.controlB.x + shift) * size, edge.controlB.y * size);
      // Separate subpaths leave disconnected edges open. Round caps meet only
      // where the underlying hex geometry shares a vertex, including branches.
      ctx.moveTo(start.x, start.y);
      ctx.bezierCurveTo(a.x, a.y, b.x, b.y, end.x, end.y);
    }
  }

  if (!hasPath) return;
  ctx.lineCap = 'round';
  for (const { color, width } of STROKES) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width * camera.zoom;
    ctx.stroke();
  }
}
