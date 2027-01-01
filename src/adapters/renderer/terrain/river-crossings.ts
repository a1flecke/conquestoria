import type { Camera } from '@/application/view-models/camera';
import type { GameMap, HexTile } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, hexToPixel, mapDistance } from '@/kernel/hex-utils';
import { getHorizontalWrapRenderCoords } from '../wrap-rendering';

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
  endpoints: readonly HexCoord[];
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
  const endpoints = new Map<string, HexCoord>();
  const seen = new Set<string>();
  for (const record of map.rivers) {
    const distance = mapDistance(map, record.from, record.to);
    if (distance > 1) {
      endpoints.set(hexKey(record.from), record.from);
      endpoints.set(hexKey(record.to), record.to);
    }
    if (distance !== 1) continue;
    const reversed = record.from.q > record.to.q ||
      (record.from.q === record.to.q && record.from.r > record.to.r);
    const from = reversed ? record.to : record.from;
    const to = reversed ? record.from : record.to;
    const key = `${hexKey(from)}:${hexKey(to)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    crossings.push(crossingEdge(from, to, wrapWidth));
  }

  const linework = { wrapWidth, crossings, endpoints: [...endpoints.values()] };
  cachedLinework.set(map.rivers, linework);
  return linework;
}

/**
 * Locate a short reflection on the same curve the static river paints. A
 * crossing is undirected, so the sample describes position and tangent only.
 */
export function riverReflectionAtCrossing(map: GameMap, from: HexCoord, to: HexCoord) {
  const { crossings, wrapWidth } = riverLinework(map);
  const wrapsTo = (a: HexCoord, b: HexCoord) =>
    a.r === b.r && (wrapWidth ? (a.q - b.q) % wrapWidth === 0 : a.q === b.q);
  const edge = crossings.find(crossing => (
    (wrapsTo(crossing.from, from) && wrapsTo(crossing.to, to)) ||
    (wrapsTo(crossing.from, to) && wrapsTo(crossing.to, from))
  ));
  if (!edge) return;
  const origin = hexToPixel(wrapsTo(edge.from, from) ? edge.from : edge.to, 1);
  const { start, end, controlA: a, controlB: b } = edge;
  // At t = 1/4, along a bank away from the centre of the crossing.
  return {
    dx: (27 * start.x + 27 * a.x + 9 * b.x + end.x) / 64 - origin.x,
    dy: (27 * start.y + 27 * a.y + 9 * b.y + end.y) / 64 - origin.y,
    tx: end.x - start.x,
    ty: end.y - start.y,
  };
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

const POOL_OUTLINE = 'M-.25 0 C-.23 -.08 -.1 -.19 .03 -.1 C.12 -.045 .26 -.08 .25 .005 C.23 .14 -.14 .13 -.25 0 Z';
let poolPath: Path2D | undefined;

/** Long records mark river-bearing tiles without describing a route across intervening terrain. */
export function drawRiverEndpoints(
  ctx: CanvasRenderingContext2D,
  camera: Camera,
  { endpoints, wrapWidth }: RiverLinework,
  chartedTile: (coord: HexCoord) => HexTile | undefined,
): void {
  const size = camera.hexSize;
  const radius = size * camera.zoom;
  for (const endpoint of endpoints) {
    const copies = wrapWidth > 0
      ? getHorizontalWrapRenderCoords(endpoint, wrapWidth, camera)
      : [endpoint];
    let tile: HexTile | undefined;
    for (const copy of copies) {
      if (!camera.isHexVisible(copy)) continue;
      tile ??= chartedTile(endpoint);
      if (!tile?.hasRiver) break;

      const world = hexToPixel(copy, size);
      const center = camera.worldToScreen(world.x, world.y);
      // Rotate a compact pool using its own tile coordinate. No part of the
      // shape depends on the location, visibility or number of partner tiles.
      const variation = Math.abs(endpoint.q * 3 + endpoint.r * 5) % 7;
      const rotation = variation * 0.47;
      const coast = tile.terrain === 'coast' || tile.terrain === 'ocean';

      const dx = Math.cos(rotation) * radius;
      const dy = Math.sin(rotation) * radius;
      poolPath ??= new Path2D(POOL_OUTLINE);
      ctx.save();
      ctx.transform(dx, dy, -dy, dx, center.x, center.y);
      ctx.fillStyle = coast ? 'rgba(130, 173, 151, 0.55)' : 'rgba(67, 92, 56, 0.72)';
      ctx.fill(poolPath);

      ctx.transform(0.76, 0, 0, 0.76, 0, -0.022);
      ctx.fillStyle = coast ? 'rgba(68, 125, 132, 0.64)' : 'rgba(88, 142, 149, 0.81)';
      ctx.fill(poolPath);
      ctx.restore();
    }
  }
}
