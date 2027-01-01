/** A stationary silhouette lifts its head and settles along the treeline. */
export function drawWoodlandDeer(
  ctx: CanvasRenderingContext2D, x: number, y: number, size: number, facing: number, progress: number,
): void {
  const lift = Math.sin(Math.PI * progress);
  const headX = 0.30 - 0.10 * lift;
  const headY = -0.03 - 0.25 * lift;
  ctx.save();
  ctx.translate(x + size * facing * 0.14, y - size * 0.18);
  ctx.scale(size * facing, size);
  ctx.globalAlpha = Math.min(1, progress * 7, (1 - progress) * 7);
  ctx.fillStyle = '#523926';
  ctx.beginPath();
  ctx.ellipse(-0.04, 0.19, 0.24, 0.038, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#8a5537';
  ctx.strokeStyle = '#583825';
  ctx.lineWidth = 0.038;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(-0.21, 0.02);
  ctx.lineTo(-0.25, 0.17);
  ctx.moveTo(-0.15, 0.03);
  ctx.lineTo(-0.12, 0.17);
  ctx.moveTo(0.045, 0.035);
  ctx.lineTo(0.055, 0.18);
  ctx.moveTo(0.12, 0.02);
  ctx.lineTo(0.14, 0.17);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(-0.30, -0.092);
  ctx.quadraticCurveTo(-0.18, -0.15, 0.04, -0.095);
  ctx.lineTo(headX - 0.07, headY + 0.01);
  ctx.lineTo(headX - 0.13, headY - 0.10);
  ctx.quadraticCurveTo(headX - 0.07, headY - 0.11, headX - 0.04, headY - 0.045);
  ctx.lineTo(headX + 0.012, headY - 0.09 + 0.012 * lift);
  ctx.lineTo(headX + 0.025, headY - 0.026);
  ctx.lineTo(headX + 0.11, headY + 0.024);
  ctx.lineTo(headX + 0.07, headY + 0.062);
  ctx.lineTo(headX - 0.027, headY + 0.056);
  ctx.quadraticCurveTo(0.20, 0.085, 0.058, 0.073);
  ctx.quadraticCurveTo(-0.12, 0.12, -0.24, 0.041);
  ctx.lineTo(-0.30, -0.092);
  ctx.fill();

  ctx.strokeStyle = '#bc8758';
  ctx.lineWidth = 0.032;
  ctx.beginPath();
  ctx.moveTo(-0.25, -0.077);
  ctx.quadraticCurveTo(-0.14, -0.122, 0.023, -0.069);
  ctx.stroke();
  ctx.restore();
}
