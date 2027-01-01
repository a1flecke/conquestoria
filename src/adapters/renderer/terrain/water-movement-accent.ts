import { getVisibility, type VisibilityMap } from '@/domain/visibility';
import type { GameMap } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { HEX_CORNERS_POINTY, hexKey, mapNeighborEdges } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import { riverReflectionAtCrossing } from './river-crossings';

export interface WaterMovementAccent {
  kind: 'river' | 'shore';
  otherSide: HexCoord;
  dx: number;
  dy: number;
  tx: number;
  ty: number;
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
): WaterMovementAccent | undefined {
  if (!quietLiveTile(map, visibility, from)?.hasRiver || !quietLiveTile(map, visibility, to)?.hasRiver) return;
  const reflection = riverReflectionAtCrossing(map, from, to);
  if (reflection) return { kind: 'river', otherSide: to, ...reflection };
}

export function selectShoreCrest(
  map: GameMap, visibility: VisibilityMap, from: HexCoord, to: HexCoord,
): WaterMovementAccent | undefined {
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
