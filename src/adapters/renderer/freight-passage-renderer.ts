export function drawFreightPassage(
  ctx: CanvasRenderingContext2D,
  screen: { x: number; y: number },
  size: number,
  entry: { x: number; y: number },
  exit: { x: number; y: number },
  open: boolean,
  showLabel: boolean,
): void {
  ctx.save();
  ctx.translate(screen.x, screen.y);
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(entry.x, entry.y);
  ctx.lineTo(0, 0);
  ctx.lineTo(exit.x, exit.y);
  ctx.strokeStyle = '#17313e';
  ctx.lineWidth = size * 0.43;
  ctx.stroke();
  ctx.strokeStyle = open ? '#55bbdf' : '#3a7185';
  ctx.lineWidth = size * 0.28;
  ctx.stroke();
  if (!open) {
    const length = Math.hypot(entry.x, entry.y) || 1;
    const gateX = -entry.y / length * size * 0.24;
    const gateY = entry.x / length * size * 0.24;
    ctx.beginPath();
    ctx.moveTo(-gateX, -gateY);
    ctx.lineTo(gateX, gateY);
    ctx.strokeStyle = '#ffc071';
    ctx.lineWidth = size * 0.14;
    ctx.stroke();
  }
  if (showLabel) {
    const label = open ? 'Open' : 'Closed';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `600 ${Math.max(9, Math.round(size * 0.2))}px sans-serif`;
    ctx.fillStyle = '#101923';
    const labelWidth = size * 1.1;
    const labelHeight = Math.max(11, size * 0.3);
    const labelBottom = size * 0.66;
    ctx.fillRect(-labelWidth / 2, labelBottom - labelHeight, labelWidth, labelHeight);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, 0, labelBottom - labelHeight / 2, labelWidth - 2);
  }
  ctx.restore();
}
