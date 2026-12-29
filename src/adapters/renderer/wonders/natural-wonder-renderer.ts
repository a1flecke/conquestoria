import { requireIndex } from '@/kernel/record-entry';
import { markTimeVaryingPaint, withAmbientBounds } from '../paint-clock';
import type { TilePresentationKind } from '@/application/view-models/tile-presentation';
import { drawNaturalWonderSpectacleEffects } from '@/adapters/renderer/wonders/natural-wonder-effects-renderer';
import { getWonderVisualDefinition, type WonderMapLandmark } from '@/application/view-models/wonders/wonder-visual-catalog';
import { getWonderSpectacleRenderMode } from '@/application/view-models/wonders/spectacle/presentation';
import { getNaturalWonderTileImage } from '@/adapters/renderer/terrain/wonder-tile-loader';

export interface NaturalWonderRenderOptions {
  ctx: CanvasRenderingContext2D;
  cx: number;
  cy: number;
  size: number;
  wonderId: string;
  presentationKind: TilePresentationKind;
  nowMs: number;
  reducedMotion: boolean;
  lowZoom: boolean;
}

function pulse(nowMs: number, reducedMotion: boolean): number {
  if (reducedMotion) return 0;
  markTimeVaryingPaint();
  return Math.sin(nowMs / 700) * 0.08;
}

function drawPeak(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number, accent: string): void {
  ctx.beginPath();
  ctx.moveTo(cx - size * 0.42, cy + size * 0.32);
  ctx.lineTo(cx - size * 0.08, cy - size * 0.36);
  ctx.lineTo(cx + size * 0.08, cy - size * 0.08);
  ctx.lineTo(cx + size * 0.28, cy - size * 0.28);
  ctx.lineTo(cx + size * 0.48, cy + size * 0.32);
  ctx.closePath();
  ctx.fillStyle = accent;
  ctx.fill();
}

function drawWave(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number, accent: string): void {
  ctx.beginPath();
  ctx.moveTo(cx - size * 0.45, cy);
  ctx.bezierCurveTo(cx - size * 0.25, cy - size * 0.22, cx - size * 0.08, cy + size * 0.22, cx + size * 0.12, cy);
  ctx.bezierCurveTo(cx + size * 0.28, cy - size * 0.18, cx + size * 0.38, cy + size * 0.16, cx + size * 0.48, cy - size * 0.04);
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(2, size * 0.08);
  ctx.stroke();
}

function drawCrystal(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number, accent: string): void {
  ctx.beginPath();
  ctx.moveTo(cx, cy - size * 0.42);
  ctx.lineTo(cx + size * 0.3, cy - size * 0.04);
  ctx.lineTo(cx + size * 0.12, cy + size * 0.4);
  ctx.lineTo(cx - size * 0.26, cy + size * 0.18);
  ctx.lineTo(cx - size * 0.18, cy - size * 0.16);
  ctx.closePath();
  ctx.fillStyle = accent;
  ctx.fill();
}

function drawLandmarkShape(
  ctx: CanvasRenderingContext2D,
  landmark: WonderMapLandmark,
  cx: number,
  cy: number,
  size: number,
  accent: string,
): void {
  if (landmark === 'volcano' || landmark === 'mountain' || landmark === 'canyon') {
    drawPeak(ctx, cx, cy, size, accent);
    return;
  }
  if (landmark === 'crystal' || landmark === 'bones' || landmark === 'ruins') {
    drawCrystal(ctx, cx, cy, size, accent);
    return;
  }
  if (landmark === 'reef' || landmark === 'bay' || landmark === 'lake' || landmark === 'falls' || landmark === 'storm') {
    drawWave(ctx, cx, cy, size, accent);
    return;
  }
  if (landmark === 'forest' || landmark === 'islands') {
    ctx.beginPath();
    ctx.moveTo(cx, cy - size * 0.45);
    ctx.lineTo(cx + size * 0.38, cy + size * 0.22);
    ctx.lineTo(cx + size * 0.12, cy + size * 0.22);
    ctx.lineTo(cx + size * 0.28, cy + size * 0.44);
    ctx.lineTo(cx - size * 0.28, cy + size * 0.44);
    ctx.lineTo(cx - size * 0.12, cy + size * 0.22);
    ctx.lineTo(cx - size * 0.38, cy + size * 0.22);
    ctx.closePath();
    ctx.fillStyle = accent;
    ctx.fill();
    return;
  }
  if (landmark === 'aurora' || landmark === 'sands') {
    drawWave(ctx, cx, cy - size * 0.12, size, accent);
    drawWave(ctx, cx, cy + size * 0.14, size * 0.8, accent);
    return;
  }

  ctx.beginPath();
  ctx.arc(cx, cy, size * 0.26, 0, Math.PI * 2);
  ctx.fillStyle = accent;
  ctx.fill();
}

/** Every shape here is drawn relative to (cx, cy, size) within ~1.1 sizes; 2 leaves a wide margin. */
const NATURAL_WONDER_AMBIENT_RADIUS = 2;

export function drawNaturalWonderLandmark(options: NaturalWonderRenderOptions): void {
  withAmbientBounds(options.cx, options.cy, options.size * NATURAL_WONDER_AMBIENT_RADIUS, () => {
    drawNaturalWonderLandmarkUnbounded(options);
  });
}

function drawNaturalWonderLandmarkUnbounded(options: NaturalWonderRenderOptions): void {
  const { ctx, cx, cy, size, wonderId, presentationKind, nowMs, reducedMotion, lowZoom } = options;
  const visual = getWonderVisualDefinition(wonderId);

  ctx.save();
  ctx.globalAlpha = presentationKind === 'last-seen' ? 0.72 : 1;

  // Draw S6 SVG hex tile if one is available for this wonder — same draw
  // dimensions as terrain tiles (2*size × √3*size, centred on the hex).
  const wonderTileImg = getNaturalWonderTileImage(wonderId);
  if (wonderTileImg && !reducedMotion) {
    // Clip to the hex path before drawing (caller's path is still active)
    ctx.save();
    ctx.beginPath();
    // Re-trace the hex boundary so clip is fresh
    const HEX_ANGLES = [-30, 30, 90, 150, 210, 270];
    for (let i = 0; i < 6; i++) {
      const rad = (Math.PI / 180) * requireIndex(HEX_ANGLES, i);
      const px = cx + Math.cos(rad) * size;
      const py = cy + Math.sin(rad) * size;
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.clip();
    ctx.drawImage(wonderTileImg, cx - size, cy - size * 0.866, size * 2, size * 1.732);
    ctx.restore();
    // Draw the glow ring and spectacle effects on top of the SVG tile
    const spectacleMode = getWonderSpectacleRenderMode({
      surface: 'map', wonderId, presentationKind, lowZoom, reducedMotion,
      discovered: presentationKind === 'live' || presentationKind === 'last-seen',
    });
    drawNaturalWonderSpectacleEffects({ ctx, cx, cy, size, wonderId, nowMs, mode: spectacleMode });
    ctx.beginPath();
    ctx.arc(cx, cy, size * 0.42, 0, Math.PI * 2);
    ctx.strokeStyle = visual.palette.glow;
    ctx.lineWidth = Math.max(1.5, size * 0.045);
    ctx.stroke();
  } else {
    // Fallback: existing procedural canvas landmark
    const anim = pulse(nowMs, reducedMotion);
    const radius = size * (0.32 + anim);
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = visual.palette.base;
    ctx.fill();
    const spectacleMode = getWonderSpectacleRenderMode({
      surface: 'map', wonderId, presentationKind, lowZoom, reducedMotion,
      discovered: presentationKind === 'live' || presentationKind === 'last-seen',
    });
    drawNaturalWonderSpectacleEffects({ ctx, cx, cy, size, wonderId, nowMs, mode: spectacleMode });
    ctx.beginPath();
    ctx.arc(cx, cy, size * 0.42, 0, Math.PI * 2);
    ctx.strokeStyle = visual.palette.glow;
    ctx.lineWidth = Math.max(1.5, size * 0.045);
    ctx.stroke();
    drawLandmarkShape(ctx, visual.mapLandmark, cx, cy, size, visual.palette.accent);
  }

  ctx.restore();
}
