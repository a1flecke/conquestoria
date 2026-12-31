import { drawFortMarker, type FortMarkerTier } from './fort-marker';
import { recordRenderOperation } from '../render-operations';

export type ImprovementTreatmentFamily =
  | 'field-rows'
  | 'worked-rock'
  | 'managed-timber'
  | 'water-wheel'
  | 'orchard-rows'
  | 'fence-lines'
  | 'small-camp'
  | 'fortification';

const TREATMENT_FAMILIES: Record<string, ImprovementTreatmentFamily> = {
  farm: 'field-rows',
  mine: 'worked-rock',
  quarry: 'worked-rock',
  lumber_camp: 'managed-timber',
  watermill: 'water-wheel',
  plantation: 'orchard-rows',
  pasture: 'fence-lines',
  camp: 'small-camp',
  oil_well: 'worked-rock',
  fort: 'fortification',
};

export function getImprovementTreatmentFamily(improvement: string): ImprovementTreatmentFamily | null {
  return TREATMENT_FAMILIES[improvement] ?? null;
}

function drawFarm(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number): void {
  // The open headlands sit inside the hex, with enough terrain left around them to retain the biome.
  ctx.beginPath();
  ctx.moveTo(cx - size * 0.62, cy + size * 0.35);
  ctx.lineTo(cx - size * 0.48, cy - size * 0.03);
  ctx.lineTo(cx - size * 0.17, cy - size * 0.09);
  ctx.lineTo(cx + size * 0.52, cy - size * 0.17);
  ctx.lineTo(cx + size * 0.65, cy + size * 0.24);
  ctx.lineTo(cx + size * 0.49, cy + size * 0.47);
  ctx.lineTo(cx - size * 0.35, cy + size * 0.59);
  ctx.closePath();
  ctx.fillStyle = 'rgba(128,106,60,0.78)';
  ctx.fill();

  ctx.strokeStyle = 'rgba(218,193,121,0.94)';
  ctx.lineWidth = Math.max(1, size * 0.061);
  ctx.beginPath();
  for (let row = 0; row < 4; row++) {
    const y = cy + size * (0.09 + row * 0.117);
    ctx.moveTo(cx - size * (0.44 + row * 0.015), y + size * 0.024);
    ctx.lineTo(cx - size * 0.06, y - size * 0.026);
    ctx.lineTo(cx + size * (0.42 + row * 0.016), y - size * 0.12);
  }
  ctx.stroke();
}

function drawWatermill(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number): void {
  // The apron quiets the canopy under the mill and leaves the tile centre open for roads.
  ctx.beginPath();
  ctx.moveTo(cx - size * 0.62, cy + size * 0.39);
  ctx.lineTo(cx - size * 0.43, cy + size * 0.18);
  ctx.lineTo(cx - size * 0.06, cy + size * 0.22);
  ctx.lineTo(cx + size * 0.26, cy + size * 0.50);
  ctx.lineTo(cx + size * 0.17, cy + size * 0.78);
  ctx.lineTo(cx - size * 0.28, cy + size * 0.68);
  ctx.closePath();
  ctx.fillStyle = 'rgba(130,125,81,0.86)';
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(cx - size * 0.47, cy + size * 0.33);
  ctx.lineTo(cx + size * 0.09, cy + size * 0.41);
  ctx.lineTo(cx + size * 0.09, cy + size * 0.59);
  ctx.lineTo(cx - size * 0.47, cy + size * 0.55);
  ctx.closePath();
  ctx.fillStyle = '#c4af83';
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(cx - size * 0.53, cy + size * 0.36);
  ctx.lineTo(cx - size * 0.34, cy + size * 0.17);
  ctx.lineTo(cx + size * 0.01, cy + size * 0.23);
  ctx.lineTo(cx + size * 0.15, cy + size * 0.44);
  ctx.lineTo(cx - size * 0.27, cy + size * 0.42);
  ctx.closePath();
  ctx.fillStyle = '#70473a';
  ctx.fill();
  ctx.strokeStyle = '#ad7956';
  ctx.lineWidth = Math.max(1, size * 0.026);
  ctx.beginPath();
  ctx.moveTo(cx - size * 0.34, cy + size * 0.18);
  ctx.lineTo(cx - size * 0.26, cy + size * 0.40);
  ctx.stroke();

  const wheelX = cx + size * 0.12;
  const wheelY = cy + size * 0.62;
  const radius = size * 0.15;
  ctx.beginPath();
  ctx.arc(wheelX, wheelY, radius, 0, Math.PI * 2);
  ctx.fillStyle = '#4c3c31';
  ctx.fill();
  ctx.moveTo(wheelX - radius, wheelY);
  ctx.lineTo(wheelX + radius, wheelY);
  ctx.moveTo(wheelX, wheelY - radius);
  ctx.lineTo(wheelX, wheelY + radius);
  ctx.strokeStyle = '#be9a60';
  ctx.lineWidth = Math.max(1, size * 0.041);
  ctx.stroke();
}

function drawRock(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  color: string,
): void {
  ctx.beginPath();
  ctx.moveTo(x - radius, y + radius * 0.6);
  ctx.lineTo(x - radius * 0.45, y - radius * 0.75);
  ctx.lineTo(x + radius * 0.55, y - radius);
  ctx.lineTo(x + radius, y + radius * 0.55);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.strokeStyle = 'rgba(45,40,34,0.65)';
  ctx.stroke();
}

export function drawImprovementTreatment(
  ctx: CanvasRenderingContext2D,
  improvement: string,
  cx: number,
  cy: number,
  size: number,
  options: { tier?: FortMarkerTier } = {},
): boolean {
  const family = getImprovementTreatmentFamily(improvement);
  if (!family) return false;
  recordRenderOperation(ctx, `improvement-treatment:${improvement}`);

  switch (improvement) {
    case 'farm':
      drawFarm(ctx, cx, cy, size);
      break;
    case 'mine':
      drawRock(ctx, cx - size * 0.2, cy + size * 0.18, size * 0.15, 'rgba(91,82,72,0.86)');
      drawRock(ctx, cx + size * 0.03, cy + size * 0.25, size * 0.19, 'rgba(112,101,87,0.88)');
      drawRock(ctx, cx + size * 0.28, cy + size * 0.2, size * 0.12, 'rgba(79,74,69,0.84)');
      break;
    case 'quarry':
      for (let step = 0; step < 3; step++) {
        const width = size * (0.68 - step * 0.16);
        ctx.beginPath();
        ctx.rect(cx - width / 2, cy + size * (0.28 - step * 0.1), width, size * 0.08);
        ctx.fillStyle = `rgba(${174 + step * 15},${166 + step * 15},${150 + step * 16},0.78)`;
        ctx.fill();
      }
      break;
    case 'oil_well':
      ctx.fillStyle = 'rgba(35,38,42,0.92)';
      ctx.fillRect(cx - size * 0.05, cy - size * 0.32, size * 0.1, size * 0.54);
      ctx.strokeStyle = 'rgba(205,185,110,0.9)';
      ctx.lineWidth = Math.max(1, size * 0.035);
      ctx.beginPath();
      ctx.moveTo(cx - size * 0.22, cy - size * 0.12);
      ctx.lineTo(cx + size * 0.22, cy - size * 0.12);
      ctx.stroke();
      break;
    case 'lumber_camp':
      ctx.strokeStyle = 'rgba(91,57,31,0.9)';
      ctx.lineWidth = Math.max(2, size * 0.07);
      for (let row = 0; row < 3; row++) {
        const y = cy + size * (0.12 + row * 0.1);
        ctx.beginPath();
        ctx.moveTo(cx - size * 0.32, y);
        ctx.lineTo(cx + size * 0.3, y - size * 0.04);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(cx + size * 0.34, cy + size * 0.02, size * 0.08, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(151,105,61,0.88)';
      ctx.fill();
      break;
    case 'watermill':
      drawWatermill(ctx, cx, cy, size);
      break;
    case 'plantation':
      for (let row = 0; row < 3; row++) {
        for (let column = 0; column < 4; column++) {
          ctx.beginPath();
          ctx.arc(
            cx - size * 0.3 + column * size * 0.2,
            cy + size * 0.03 + row * size * 0.13,
            size * 0.055,
            0,
            Math.PI * 2,
          );
          ctx.fillStyle = 'rgba(76,121,55,0.82)';
          ctx.fill();
        }
      }
      break;
    case 'pasture':
      ctx.strokeStyle = 'rgba(112,79,45,0.88)';
      ctx.lineWidth = Math.max(1, size * 0.035);
      for (const xOffset of [-0.36, 0, 0.36]) {
        ctx.beginPath();
        ctx.moveTo(cx + size * xOffset, cy - size * 0.02);
        ctx.lineTo(cx + size * xOffset, cy + size * 0.36);
        ctx.stroke();
      }
      for (const yOffset of [0.08, 0.26]) {
        ctx.beginPath();
        ctx.moveTo(cx - size * 0.4, cy + size * yOffset);
        ctx.lineTo(cx + size * 0.4, cy + size * (yOffset - 0.04));
        ctx.stroke();
      }
      break;
    case 'camp':
      ctx.beginPath();
      ctx.moveTo(cx - size * 0.24, cy + size * 0.3);
      ctx.lineTo(cx, cy - size * 0.04);
      ctx.lineTo(cx + size * 0.24, cy + size * 0.3);
      ctx.closePath();
      ctx.fillStyle = 'rgba(190,148,96,0.84)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(85,58,35,0.9)';
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx + size * 0.3, cy + size * 0.28, size * 0.055, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(226,145,48,0.9)';
      ctx.fill();
      break;
    case 'fort':
      drawFortMarker(ctx, cx, cy, size, options.tier ?? 'fort');
      break;
  }

  return true;
}
