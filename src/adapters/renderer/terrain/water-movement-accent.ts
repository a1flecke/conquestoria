import { getVisibility, type VisibilityMap } from '@/domain/visibility';
import type { GameMap } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { HEX_CORNERS_POINTY, hexKey, mapNeighborEdges, mapNeighbors } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import { riverReflectionAtCrossing } from './river-crossings';

export const FISH_SCHOOL_DURATION_MS = 460;

export function hasFishSchoolClearance(map: GameMap, visibility: VisibilityMap, anchor: HexCoord): boolean {
  const tile = quietLiveTile(map, visibility, anchor);
  return tile?.terrain === 'coast' && tile.improvement === 'none'
    && !mapNeighbors(map, anchor).some(coord => getVisibility(visibility, coord) === 'visible'
      && map.tiles[hexKey(coord)]?.wonder);
}

export interface WaterMovementAccent<Kind extends 'river' | 'shore' | 'fish' = 'river' | 'shore' | 'fish'> {
  kind: Kind;
  otherSide: HexCoord;
  dx: number;
  dy: number;
  tx: number;
  ty: number;
}

export interface FishSchoolFrame {
  x: number;
  y: number;
  water: WaterMovementAccent;
  progress: number;
}

function quietLiveTile(map: GameMap, visibility: VisibilityMap, coord: HexCoord) {
  if (getVisibility(visibility, coord) !== 'visible') return;
  const tile = map.tiles[hexKey(coord)];
  if (tile && !tile.hasRoad && !tile.wonder && !tile.freightPassage) return tile;
}

export function isLiveWaterAccent(
  map: GameMap, visibility: VisibilityMap, anchor: HexCoord, accent: WaterMovementAccent,
): boolean {
  const tile = quietLiveTile(map, visibility, anchor);
  const other = quietLiveTile(map, visibility, accent.otherSide);
  if (!tile || !other) return false;
  if (accent.kind === 'river') return tile.hasRiver && other.hasRiver;
  return tile.terrain === 'coast' && other.terrain !== 'coast' && other.terrain !== 'ocean';
}

export function selectRiverRipple(
  map: GameMap, visibility: VisibilityMap, from: HexCoord, to: HexCoord,
): WaterMovementAccent<'river'> | undefined {
  if (!quietLiveTile(map, visibility, from)?.hasRiver || !quietLiveTile(map, visibility, to)?.hasRiver) return;
  const reflection = riverReflectionAtCrossing(map, from, to);
  if (reflection) return { kind: 'river', otherSide: to, ...reflection };
}

export function selectShoreCrest(
  map: GameMap, visibility: VisibilityMap, from: HexCoord, to: HexCoord,
): WaterMovementAccent<'shore'> | undefined {
  if (quietLiveTile(map, visibility, from)?.terrain !== 'coast' ||
    !quietLiveTile(map, visibility, to)) return;
  for (const { neighbor, direction } of mapNeighborEdges(map, from)) {
    const land = quietLiveTile(map, visibility, neighbor);
    if (!land || land.terrain === 'coast' || land.terrain === 'ocean') continue;
    const corner = (6 - direction) % 6;
    const a = requireIndex(HEX_CORNERS_POINTY, corner);
    const b = requireIndex(HEX_CORNERS_POINTY, (corner + 1) % 6);
    return {
      kind: 'shore', otherSide: neighbor,
      dx: (a.dx + b.dx) / 2, dy: (a.dy + b.dy) / 2, tx: b.dx - a.dx, ty: b.dy - a.dy,
    };
  }
}

/** A small curved glint widens in place on an undirected river, or washes toward charted sand. */
export function drawWaterMovementAccent(
  ctx: CanvasRenderingContext2D, x: number, y: number, size: number, accent: WaterMovementAccent, progress: number,
): void {
  if (accent.kind === 'fish') {
    drawFishSchool(ctx, x, y, size, accent, progress);
    return;
  }
  const shore = accent.kind === 'shore';
  const advance = shore ? 0.75 + 0.20 * progress : 1;
  const cx = x + accent.dx * size * advance;
  const cy = y + accent.dy * size * advance;
  const half = size * (shore ? 0.23 + progress * 0.08 : 0.055 + progress * 0.13);
  const bow = size * (shore ? 0.06 : 0.03);
  const dx = accent.tx * half;
  const dy = accent.ty * half;
  ctx.save();
  ctx.globalAlpha = Math.sin(Math.PI * progress) * (shore ? 0.66 : 0.73);
  ctx.strokeStyle = shore ? '#e3e5be' : '#c1e1d2';
  ctx.lineWidth = Math.max(0.8, size * (shore ? 0.045 : 0.033));
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(cx - dx, cy - dy);
  ctx.quadraticCurveTo(cx - accent.ty * bow, cy + accent.tx * bow, cx + dx, cy + dy);
  ctx.stroke();
  ctx.restore();
}

// In local shoreline coordinates, the school sweeps from the shelf toward
// deeper water around the tile center used by resource and terrain markers.
const SCHOOL_FORMATION = [
  { forward: 0.13, side: 0.02, length: 0.087 },
  { forward: -0.10, side: 0.13, length: 0.073 },
  { forward: -0.14, side: -0.09, length: 0.065 },
] as const;

function drawFishSchool(
  ctx: CanvasRenderingContext2D, x: number, y: number, size: number,
  { dx, dy, tx, ty }: WaterMovementAccent, progress: number,
): void {
  const sweep = 1.1 * progress;
  const edgeRadius = Math.hypot(dx, dy);
  const normal = 0.56 * Math.cos(sweep) / edgeRadius;
  const along = 0.56 * Math.sin(sweep) - 0.19;
  const cx = x + size * (dx * normal + tx * along);
  const cy = y + size * (dy * normal + ty * along);
  const turn = sweep + 0.3;
  const vx = tx * Math.cos(turn) - dx / edgeRadius * Math.sin(turn);
  const vy = ty * Math.cos(turn) - dy / edgeRadius * Math.sin(turn);
  const heading = Math.atan2(vy, vx);

  ctx.save();
  ctx.globalAlpha = Math.sin(Math.PI * progress) * 0.72;
  ctx.fillStyle = '#174c59';
  ctx.beginPath();
  for (const fish of SCHOOL_FORMATION) {
    const fx = cx + size * (vx * fish.forward - vy * fish.side);
    const fy = cy + size * (vy * fish.forward + vx * fish.side);
    const length = size * fish.length * (1 - 0.18 * progress);
    const tail = length * 1.63;
    const fin = length * 0.43;
    ctx.moveTo(fx + vx * length, fy + vy * length);
    ctx.ellipse(fx, fy, length, length * 0.36, heading, 0, 2 * Math.PI);
    ctx.moveTo(fx - vx * length * 0.75, fy - vy * length * 0.75);
    ctx.lineTo(fx - vx * tail - vy * fin, fy - vy * tail + vx * fin);
    ctx.lineTo(fx - vx * tail + vy * fin, fy - vy * tail - vx * fin);
    ctx.closePath();
  }
  ctx.fill();
  ctx.restore();
}
