import { entryOf } from '@/kernel/record-entry';
import { requireIndex } from '@/kernel/record-entry';
import { markTimeVaryingPaint } from '../paint-clock';
import { recordRenderOperation } from '../render-operations';
import type { LegendaryWonderLandmarkMetadata } from '@/application/view-models/wonders/legendary-wonder-landmark-types';

export const SUPPORTED_BESPOKE_LEGENDARY_LANDMARK_ASSET_KEYS = [
  'standing-stones-bespoke',
  'great-pyramid-bespoke',
  'tidemother-colossus-bespoke',
  'oracle-of-delphi-bespoke',
  'terracotta-army-bespoke',
  'grand-canal-bespoke',
  'sun-spire-bespoke',
  'world-archive-bespoke',
  'starvault-observatory-bespoke',
  'storm-signal-spire-bespoke',
  'internet-bespoke',
  'crac-des-chevaliers-bespoke',
  'moonwell-gardens-bespoke',
  'ironroot-foundry-bespoke',
  'tidecaller-bastion-bespoke',
  'leviathan-drydock-bespoke',
  'whispering-exchange-bespoke',
  'hall-of-champions-bespoke',
  'gate-of-the-world-bespoke',
  'manhattan-project-bespoke',
  'sistine-vault-bespoke',
  'codex-eternal-bespoke',
  'navigators-compass-bespoke',
  'palace-of-the-sun-bespoke',
  'iron-arsenal-bespoke',
  'merchant-admiralty-bespoke',
  'crystal-palace-bespoke',
  'suez-canal-bespoke',
  'continental-congress-bespoke',
  'eiffel-tower-bespoke',
  'brooklyn-bridge-bespoke',
  'trans-siberian-railway-bespoke',
  'panama-canal-bespoke',
  'empire-state-building-bespoke',
  'hoover-dam-bespoke',
  'wright-flyer-bespoke',
  'united-nations-bespoke',
  'apollo-program-bespoke',
  'norad-bespoke',
  'open-intelligence-commons-bespoke',
  'lunar-gateway-bespoke',
] as const;

export type LegendaryWonderBespokeAssetKey = typeof SUPPORTED_BESPOKE_LEGENDARY_LANDMARK_ASSET_KEYS[number];

export interface LegendaryWonderBespokeDrawOptions {
  ctx: CanvasRenderingContext2D;
  cx: number;
  cy: number;
  radius: number;
  metadata: LegendaryWonderLandmarkMetadata;
  reducedMotion: boolean;
  nowMs: number;
}

export interface LegendaryWonderBespokeAsset {
  key: LegendaryWonderBespokeAssetKey;
  draw: (options: LegendaryWonderBespokeDrawOptions) => void;
}

const BESPOKE_ASSETS: Record<LegendaryWonderBespokeAssetKey, LegendaryWonderBespokeAsset> = {
  'standing-stones-bespoke': { key: 'standing-stones-bespoke', draw: drawStandingStones },
  'great-pyramid-bespoke': { key: 'great-pyramid-bespoke', draw: drawGreatPyramid },
  'tidemother-colossus-bespoke': { key: 'tidemother-colossus-bespoke', draw: drawTidemotherColossus },
  'oracle-of-delphi-bespoke': { key: 'oracle-of-delphi-bespoke', draw: drawOracleOfDelphi },
  'terracotta-army-bespoke': { key: 'terracotta-army-bespoke', draw: drawTerracottaArmy },
  'grand-canal-bespoke': { key: 'grand-canal-bespoke', draw: drawGrandCanal },
  'sun-spire-bespoke': { key: 'sun-spire-bespoke', draw: drawSunSpire },
  'world-archive-bespoke': { key: 'world-archive-bespoke', draw: drawWorldArchive },
  'starvault-observatory-bespoke': { key: 'starvault-observatory-bespoke', draw: drawStarvaultObservatory },
  'storm-signal-spire-bespoke': { key: 'storm-signal-spire-bespoke', draw: drawStormSignalSpire },
  'internet-bespoke': { key: 'internet-bespoke', draw: drawInternet },
  'crac-des-chevaliers-bespoke': { key: 'crac-des-chevaliers-bespoke', draw: drawCracDesChevaliers },
  'moonwell-gardens-bespoke': { key: 'moonwell-gardens-bespoke', draw: drawMoonwellGardens },
  'ironroot-foundry-bespoke': { key: 'ironroot-foundry-bespoke', draw: drawIronrootFoundry },
  'tidecaller-bastion-bespoke': { key: 'tidecaller-bastion-bespoke', draw: drawTidecallerBastion },
  'leviathan-drydock-bespoke': { key: 'leviathan-drydock-bespoke', draw: drawLeviathanDrydock },
  'whispering-exchange-bespoke': { key: 'whispering-exchange-bespoke', draw: drawWhisperingExchange },
  'hall-of-champions-bespoke': { key: 'hall-of-champions-bespoke', draw: drawHallOfChampions },
  'gate-of-the-world-bespoke': { key: 'gate-of-the-world-bespoke', draw: drawGateOfTheWorld },
  'manhattan-project-bespoke': { key: 'manhattan-project-bespoke', draw: drawManhattanProject },
  'sistine-vault-bespoke': { key: 'sistine-vault-bespoke', draw: drawSistineVault },
  'codex-eternal-bespoke': { key: 'codex-eternal-bespoke', draw: drawCodexEternal },
  'navigators-compass-bespoke': { key: 'navigators-compass-bespoke', draw: drawNavigatorsCompass },
  'palace-of-the-sun-bespoke': { key: 'palace-of-the-sun-bespoke', draw: drawPalaceOfTheSun },
  'iron-arsenal-bespoke': { key: 'iron-arsenal-bespoke', draw: drawIronArsenal },
  'merchant-admiralty-bespoke': { key: 'merchant-admiralty-bespoke', draw: drawMerchantAdmiralty },
  'crystal-palace-bespoke': { key: 'crystal-palace-bespoke', draw: drawCrystalPalace },
  'suez-canal-bespoke': { key: 'suez-canal-bespoke', draw: drawSuezCanal },
  'continental-congress-bespoke': { key: 'continental-congress-bespoke', draw: drawContinentalCongress },
  'eiffel-tower-bespoke': { key: 'eiffel-tower-bespoke', draw: drawEiffelTower },
  'brooklyn-bridge-bespoke': { key: 'brooklyn-bridge-bespoke', draw: drawBrooklynBridge },
  'trans-siberian-railway-bespoke': { key: 'trans-siberian-railway-bespoke', draw: drawTransSiberianRailway },
  'panama-canal-bespoke':           { key: 'panama-canal-bespoke',           draw: drawPanamaCanal },
  'empire-state-building-bespoke':  { key: 'empire-state-building-bespoke',  draw: drawEmpireStateBuilding },
  'hoover-dam-bespoke':             { key: 'hoover-dam-bespoke',             draw: drawHooverDam },
  'wright-flyer-bespoke':           { key: 'wright-flyer-bespoke',           draw: drawWrightFlyer },
  'united-nations-bespoke':         { key: 'united-nations-bespoke',         draw: drawUnitedNations },
  'apollo-program-bespoke':         { key: 'apollo-program-bespoke',         draw: drawApolloProgram },
  'norad-bespoke':                  { key: 'norad-bespoke',                  draw: drawNorad },
  'open-intelligence-commons-bespoke': { key: 'open-intelligence-commons-bespoke', draw: drawOpenIntelligenceCommons },
  'lunar-gateway-bespoke': { key: 'lunar-gateway-bespoke', draw: drawLunarGateway },
};

export function resolveLegendaryWonderBespokeAsset(assetKey: string | undefined): LegendaryWonderBespokeAsset | null {
  if (!assetKey) return null;
  return entryOf(BESPOKE_ASSETS, assetKey) ?? null;
}

function markBespoke(ctx: CanvasRenderingContext2D, key: LegendaryWonderBespokeAssetKey): void {
  recordRenderOperation(ctx, `bespoke:${key}`);
}

function drawStandingStones(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'standing-stones-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.06);

  const pillarWidth = radius * 0.16;
  const pillarHeight = radius * 0.72;
  for (let index = 0; index < 5; index += 1) {
    const angle = Math.PI + (Math.PI * index) / 4;
    const px = cx + Math.cos(angle) * radius * 0.52;
    const py = cy + Math.sin(angle) * radius * 0.3;
    ctx.beginPath();
    ctx.rect(px - pillarWidth / 2, py - pillarHeight, pillarWidth, pillarHeight);
    ctx.fill();
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.16, cy - pillarHeight);
  ctx.lineTo(cx + radius * 0.16, cy - pillarHeight);
  ctx.strokeStyle = metadata.palette.base;
  ctx.lineWidth = Math.max(1, radius * 0.1);
  ctx.stroke();
}

function drawGreatPyramid(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'great-pyramid-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.moveTo(cx, cy - radius * 0.68);
  ctx.lineTo(cx + radius * 0.58, cy + radius * 0.5);
  ctx.lineTo(cx - radius * 0.58, cy + radius * 0.5);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(cx, cy - radius * 0.68);
  ctx.lineTo(cx, cy + radius * 0.5);
  ctx.strokeStyle = metadata.palette.base;
  ctx.lineWidth = Math.max(1, radius * 0.04);
  ctx.stroke();

  ctx.beginPath();
  ctx.rect(cx - radius * 0.06, cy + radius * 0.28, radius * 0.12, radius * 0.22);
  ctx.fillStyle = metadata.palette.base;
  ctx.fill();
}

function drawTidemotherColossus(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'tidemother-colossus-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  // Straddling legs, like a colossus standing over a harbor gateway.
  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.44, cy + radius * 0.62);
  ctx.lineTo(cx - radius * 0.16, cy - radius * 0.1);
  ctx.lineTo(cx + radius * 0.16, cy - radius * 0.1);
  ctx.lineTo(cx + radius * 0.44, cy + radius * 0.62);
  ctx.lineTo(cx + radius * 0.24, cy + radius * 0.62);
  ctx.lineTo(cx, cy + radius * 0.14);
  ctx.lineTo(cx - radius * 0.24, cy + radius * 0.62);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Torso and raised arm.
  ctx.beginPath();
  ctx.arc(cx, cy - radius * 0.4, radius * 0.22, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(cx + radius * 0.14, cy - radius * 0.5);
  ctx.lineTo(cx + radius * 0.4, cy - radius * 0.78);
  ctx.strokeStyle = metadata.palette.base;
  ctx.lineWidth = Math.max(1, radius * 0.06);
  ctx.stroke();

  // Waves at the base.
  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.6, cy + radius * 0.62);
  ctx.quadraticCurveTo(cx - radius * 0.3, cy + radius * 0.72, cx, cy + radius * 0.62);
  ctx.quadraticCurveTo(cx + radius * 0.3, cy + radius * 0.52, cx + radius * 0.6, cy + radius * 0.62);
  ctx.strokeStyle = metadata.palette.base;
  ctx.lineWidth = Math.max(1, radius * 0.05);
  ctx.stroke();
}

function drawOracleOfDelphi(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'oracle-of-delphi-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.moveTo(cx, cy - radius * 0.72);
  ctx.lineTo(cx + radius * 0.24, cy - radius * 0.1);
  ctx.lineTo(cx - radius * 0.24, cy - radius * 0.1);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx, cy - radius * 0.18, radius * 0.16, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.46, cy + radius * 0.58);
  ctx.lineTo(cx - radius * 0.18, cy - radius * 0.05);
  ctx.moveTo(cx + radius * 0.46, cy + radius * 0.58);
  ctx.lineTo(cx + radius * 0.18, cy - radius * 0.05);
  ctx.moveTo(cx - radius * 0.34, cy + radius * 0.2);
  ctx.lineTo(cx + radius * 0.34, cy + radius * 0.2);
  ctx.stroke();
}

function drawGrandCanal(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'grand-canal-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.rect(cx - radius * 0.68, cy - radius * 0.44, radius * 1.36, radius * 0.88);
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.56, cy - radius * 0.18);
  ctx.lineTo(cx + radius * 0.56, cy - radius * 0.18);
  ctx.moveTo(cx - radius * 0.56, cy + radius * 0.12);
  ctx.lineTo(cx + radius * 0.56, cy + radius * 0.12);
  ctx.strokeStyle = metadata.palette.base;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx, cy + radius * 0.44, radius * 0.44, Math.PI, Math.PI * 2);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();
}

function drawSunSpire(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'sun-spire-bespoke');
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.arc(cx, cy - radius * 0.48, radius * 0.24, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();

  ctx.beginPath();
  for (let index = 0; index < 8; index += 1) {
    const angle = (Math.PI * 2 * index) / 8;
    ctx.moveTo(cx + Math.cos(angle) * radius * 0.34, cy - radius * 0.48 + Math.sin(angle) * radius * 0.34);
    ctx.lineTo(cx + Math.cos(angle) * radius * 0.52, cy - radius * 0.48 + Math.sin(angle) * radius * 0.52);
  }
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(cx, cy - radius * 0.28);
  ctx.lineTo(cx + radius * 0.3, cy + radius * 0.64);
  ctx.lineTo(cx, cy + radius * 0.42);
  ctx.lineTo(cx - radius * 0.3, cy + radius * 0.64);
  ctx.closePath();
  ctx.fillStyle = metadata.palette.accent;
  ctx.fill();
  ctx.stroke();
}

function drawWorldArchive(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'world-archive-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.rect(cx - radius * 0.64, cy - radius * 0.56, radius * 1.28, radius * 1.08);
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  for (let index = 0; index < 4; index += 1) {
    const x = cx - radius * 0.48 + index * radius * 0.32;
    ctx.moveTo(x, cy - radius * 0.46);
    ctx.lineTo(x, cy + radius * 0.46);
  }
  ctx.moveTo(cx - radius * 0.52, cy - radius * 0.12);
  ctx.lineTo(cx + radius * 0.52, cy - radius * 0.12);
  ctx.moveTo(cx - radius * 0.52, cy + radius * 0.2);
  ctx.lineTo(cx + radius * 0.52, cy + radius * 0.2);
  ctx.strokeStyle = metadata.palette.base;
  ctx.stroke();

  ctx.beginPath();
  ctx.rect(cx - radius * 0.16, cy - radius * 0.24, radius * 0.32, radius * 0.48);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

function drawStarvaultObservatory(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'starvault-observatory-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.arc(cx, cy + radius * 0.28, radius * 0.62, Math.PI, Math.PI * 2);
  ctx.lineTo(cx + radius * 0.62, cy + radius * 0.48);
  ctx.lineTo(cx - radius * 0.62, cy + radius * 0.48);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx, cy - radius * 0.08, radius * 0.22, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.42, cy - radius * 0.58);
  ctx.lineTo(cx - radius * 0.32, cy - radius * 0.46);
  ctx.moveTo(cx + radius * 0.42, cy - radius * 0.54);
  ctx.lineTo(cx + radius * 0.52, cy - radius * 0.42);
  ctx.moveTo(cx, cy - radius * 0.74);
  ctx.lineTo(cx, cy - radius * 0.56);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();
}

function drawStormSignalSpire(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'storm-signal-spire-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.moveTo(cx, cy - radius * 0.72);
  ctx.lineTo(cx + radius * 0.24, cy + radius * 0.62);
  ctx.lineTo(cx, cy + radius * 0.42);
  ctx.lineTo(cx - radius * 0.24, cy + radius * 0.62);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.5, cy - radius * 0.36);
  ctx.lineTo(cx - radius * 0.28, cy - radius * 0.24);
  ctx.lineTo(cx - radius * 0.5, cy - radius * 0.12);
  ctx.moveTo(cx + radius * 0.5, cy - radius * 0.36);
  ctx.lineTo(cx + radius * 0.28, cy - radius * 0.24);
  ctx.lineTo(cx + radius * 0.5, cy - radius * 0.12);
  ctx.moveTo(cx - radius * 0.68, cy + radius * 0.06);
  ctx.lineTo(cx - radius * 0.36, cy + radius * 0.18);
  ctx.moveTo(cx + radius * 0.68, cy + radius * 0.06);
  ctx.lineTo(cx + radius * 0.36, cy + radius * 0.18);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();
}

function drawInternet(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'internet-bespoke');
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.06);

  const nodes = [
    { x: cx, y: cy - radius * 0.5 },
    { x: cx + radius * 0.52, y: cy - radius * 0.16 },
    { x: cx + radius * 0.32, y: cy + radius * 0.48 },
    { x: cx - radius * 0.32, y: cy + radius * 0.48 },
    { x: cx - radius * 0.52, y: cy - radius * 0.16 },
    { x: cx, y: cy },
  ];

  ctx.beginPath();
  for (let index = 0; index < nodes.length - 1; index += 1) {
    const node = requireIndex(nodes, index);
    const next = requireIndex(nodes, (index + 1) % (nodes.length - 1));
    ctx.moveTo(node.x, node.y);
    ctx.lineTo(next.x, next.y);
    ctx.moveTo(node.x, node.y);
    ctx.lineTo(requireIndex(nodes, 5).x, requireIndex(nodes, 5).y);
  }
  ctx.stroke();

  for (const node of nodes) {
    ctx.beginPath();
    ctx.arc(node.x, node.y, radius * 0.13, 0, Math.PI * 2);
    ctx.fillStyle = node === nodes[5] ? metadata.palette.glow : metadata.palette.accent;
    ctx.fill();
    ctx.strokeStyle = metadata.palette.glow;
    ctx.stroke();
  }
}

function drawMoonwellGardens(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'moonwell-gardens-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.arc(cx, cy + radius * 0.2, radius * 0.52, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx - radius * 0.08, cy - radius * 0.42, radius * 0.28, Math.PI * 0.2, Math.PI * 1.6);
  ctx.arc(cx + radius * 0.04, cy - radius * 0.42, radius * 0.22, Math.PI * 1.55, Math.PI * 0.25, true);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.56, cy + radius * 0.36);
  ctx.lineTo(cx - radius * 0.24, cy + radius * 0.18);
  ctx.lineTo(cx - radius * 0.08, cy + radius * 0.44);
  ctx.moveTo(cx + radius * 0.56, cy + radius * 0.36);
  ctx.lineTo(cx + radius * 0.24, cy + radius * 0.18);
  ctx.lineTo(cx + radius * 0.08, cy + radius * 0.44);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();
}

function drawIronrootFoundry(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'ironroot-foundry-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.36, cy + radius * 0.58);
  ctx.lineTo(cx - radius * 0.22, cy - radius * 0.48);
  ctx.lineTo(cx + radius * 0.22, cy - radius * 0.48);
  ctx.lineTo(cx + radius * 0.36, cy + radius * 0.58);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.rect(cx - radius * 0.14, cy - radius * 0.18, radius * 0.28, radius * 0.42);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.56, cy + radius * 0.58);
  ctx.lineTo(cx - radius * 0.24, cy + radius * 0.34);
  ctx.lineTo(cx - radius * 0.5, cy + radius * 0.08);
  ctx.moveTo(cx + radius * 0.56, cy + radius * 0.58);
  ctx.lineTo(cx + radius * 0.24, cy + radius * 0.34);
  ctx.lineTo(cx + radius * 0.5, cy + radius * 0.08);
  ctx.moveTo(cx - radius * 0.28, cy - radius * 0.02);
  ctx.lineTo(cx + radius * 0.28, cy - radius * 0.02);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();
}

function drawTidecallerBastion(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'tidecaller-bastion-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.58, cy + radius * 0.32);
  ctx.lineTo(cx - radius * 0.58, cy - radius * 0.28);
  ctx.lineTo(cx - radius * 0.38, cy - radius * 0.28);
  ctx.lineTo(cx - radius * 0.38, cy - radius * 0.48);
  ctx.lineTo(cx - radius * 0.16, cy - radius * 0.48);
  ctx.lineTo(cx - radius * 0.16, cy - radius * 0.28);
  ctx.lineTo(cx + radius * 0.16, cy - radius * 0.28);
  ctx.lineTo(cx + radius * 0.16, cy - radius * 0.48);
  ctx.lineTo(cx + radius * 0.38, cy - radius * 0.48);
  ctx.lineTo(cx + radius * 0.38, cy - radius * 0.28);
  ctx.lineTo(cx + radius * 0.58, cy - radius * 0.28);
  ctx.lineTo(cx + radius * 0.58, cy + radius * 0.32);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx, cy + radius * 0.42, radius * 0.52, Math.PI, Math.PI * 2);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.52, cy + radius * 0.52);
  ctx.lineTo(cx - radius * 0.18, cy + radius * 0.42);
  ctx.lineTo(cx + radius * 0.18, cy + radius * 0.52);
  ctx.lineTo(cx + radius * 0.52, cy + radius * 0.42);
  ctx.stroke();
}

function drawLeviathanDrydock(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'leviathan-drydock-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.62, cy + radius * 0.24);
  ctx.lineTo(cx - radius * 0.36, cy + radius * 0.52);
  ctx.lineTo(cx + radius * 0.36, cy + radius * 0.52);
  ctx.lineTo(cx + radius * 0.62, cy + radius * 0.24);
  ctx.lineTo(cx + radius * 0.34, cy - radius * 0.12);
  ctx.lineTo(cx - radius * 0.34, cy - radius * 0.12);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  for (let index = 0; index < 4; index += 1) {
    const x = cx - radius * 0.36 + index * radius * 0.24;
    ctx.moveTo(x, cy + radius * 0.5);
    ctx.lineTo(cx, cy - radius * 0.44 + index * radius * 0.05);
  }
  ctx.moveTo(cx - radius * 0.46, cy + radius * 0.04);
  ctx.lineTo(cx + radius * 0.46, cy + radius * 0.04);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();

  ctx.beginPath();
  ctx.rect(cx - radius * 0.5, cy - radius * 0.58, radius * 0.16, radius * 0.36);
  ctx.rect(cx + radius * 0.34, cy - radius * 0.58, radius * 0.16, radius * 0.36);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

function drawWhisperingExchange(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'whispering-exchange-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.rect(cx - radius * 0.52, cy - radius * 0.28, radius * 1.04, radius * 0.56);
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx - radius * 0.22, cy + radius * 0.08, radius * 0.14, 0, Math.PI * 2);
  ctx.arc(cx + radius * 0.22, cy + radius * 0.08, radius * 0.14, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.64, cy - radius * 0.48);
  ctx.lineTo(cx - radius * 0.28, cy - radius * 0.62);
  ctx.lineTo(cx + radius * 0.08, cy - radius * 0.48);
  ctx.moveTo(cx + radius * 0.64, cy - radius * 0.48);
  ctx.lineTo(cx + radius * 0.28, cy - radius * 0.62);
  ctx.lineTo(cx - radius * 0.08, cy - radius * 0.48);
  ctx.moveTo(cx - radius * 0.38, cy + radius * 0.38);
  ctx.lineTo(cx + radius * 0.38, cy + radius * 0.38);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();
}

function drawHallOfChampions(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'hall-of-champions-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.58, cy - radius * 0.22);
  ctx.lineTo(cx, cy - radius * 0.58);
  ctx.lineTo(cx + radius * 0.58, cy - radius * 0.22);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  for (let index = 0; index < 3; index += 1) {
    const x = cx - radius * 0.32 + index * radius * 0.32;
    ctx.rect(x - radius * 0.06, cy - radius * 0.18, radius * 0.12, radius * 0.58);
  }
  ctx.fillStyle = metadata.palette.accent;
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx - radius * 0.18, cy + radius * 0.04, radius * 0.28, Math.PI * 0.55, Math.PI * 1.35);
  ctx.arc(cx + radius * 0.18, cy + radius * 0.04, radius * 0.28, Math.PI * 1.65, Math.PI * 0.45, true);
  ctx.moveTo(cx - radius * 0.48, cy + radius * 0.5);
  ctx.lineTo(cx + radius * 0.48, cy + radius * 0.5);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();
}

function drawGateOfTheWorld(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'gate-of-the-world-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.54, cy + radius * 0.56);
  ctx.lineTo(cx - radius * 0.54, cy - radius * 0.08);
  ctx.arc(cx, cy - radius * 0.08, radius * 0.54, Math.PI, Math.PI * 2);
  ctx.lineTo(cx + radius * 0.54, cy + radius * 0.56);
  ctx.lineTo(cx + radius * 0.28, cy + radius * 0.56);
  ctx.lineTo(cx + radius * 0.28, cy - radius * 0.02);
  ctx.arc(cx, cy - radius * 0.02, radius * 0.28, 0, Math.PI, true);
  ctx.lineTo(cx - radius * 0.28, cy + radius * 0.56);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.66, cy + radius * 0.2);
  ctx.lineTo(cx - radius * 0.26, cy + radius * 0.08);
  ctx.lineTo(cx + radius * 0.1, cy + radius * 0.2);
  ctx.lineTo(cx + radius * 0.66, cy + radius * 0.04);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();
}

function drawManhattanProject(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'manhattan-project-bespoke');
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.06);

  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.5, 0, Math.PI * 2);
  ctx.moveTo(cx - radius * 0.62, cy);
  ctx.lineTo(cx + radius * 0.62, cy);
  ctx.moveTo(cx - radius * 0.34, cy - radius * 0.5);
  ctx.lineTo(cx + radius * 0.34, cy + radius * 0.5);
  ctx.moveTo(cx + radius * 0.34, cy - radius * 0.5);
  ctx.lineTo(cx - radius * 0.34, cy + radius * 0.5);
  ctx.stroke();

  ctx.beginPath();
  ctx.rect(cx - radius * 0.16, cy - radius * 0.16, radius * 0.32, radius * 0.32);
  ctx.fillStyle = metadata.palette.accent;
  ctx.fill();
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.1, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

function drawSistineVault(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'sistine-vault-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  // Arched vault body
  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.56, cy + radius * 0.54);
  ctx.lineTo(cx - radius * 0.56, cy - radius * 0.12);
  ctx.arc(cx, cy - radius * 0.12, radius * 0.56, Math.PI, Math.PI * 2);
  ctx.lineTo(cx + radius * 0.56, cy + radius * 0.54);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Inner arch
  ctx.beginPath();
  ctx.arc(cx, cy - radius * 0.04, radius * 0.34, Math.PI, Math.PI * 2);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();

  // Columns
  ctx.beginPath();
  for (const x of [cx - radius * 0.38, cx + radius * 0.38]) {
    ctx.moveTo(x, cy + radius * 0.52);
    ctx.lineTo(x, cy - radius * 0.08);
  }
  ctx.strokeStyle = metadata.palette.base;
  ctx.stroke();
}

function drawCodexEternal(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'codex-eternal-bespoke');
  ctx.fillStyle = metadata.palette.accent;
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.07);

  // Book cover
  ctx.beginPath();
  ctx.rect(cx - radius * 0.52, cy - radius * 0.58, radius * 1.04, radius * 1.12);
  ctx.fill();
  ctx.stroke();

  // Spine
  ctx.beginPath();
  ctx.rect(cx - radius * 0.52, cy - radius * 0.58, radius * 0.14, radius * 1.12);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();

  // Text lines
  ctx.beginPath();
  ctx.strokeStyle = metadata.palette.base;
  for (let index = 0; index < 5; index += 1) {
    const y = cy - radius * 0.36 + index * radius * 0.22;
    ctx.moveTo(cx - radius * 0.28, y);
    ctx.lineTo(cx + radius * 0.38, y);
  }
  ctx.stroke();
}

function drawNavigatorsCompass(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'navigators-compass-bespoke');
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.06);

  // Outer compass ring
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.58, 0, Math.PI * 2);
  ctx.strokeStyle = metadata.palette.accent;
  ctx.stroke();

  // Cardinal points
  const angles = [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2];
  ctx.beginPath();
  for (const angle of angles) {
    ctx.moveTo(cx + Math.cos(angle) * radius * 0.58, cy + Math.sin(angle) * radius * 0.58);
    ctx.lineTo(cx + Math.cos(angle) * radius * 0.44, cy + Math.sin(angle) * radius * 0.44);
  }
  ctx.strokeStyle = metadata.palette.glow;
  ctx.stroke();

  // Compass needle (north pointing up)
  ctx.beginPath();
  ctx.moveTo(cx, cy - radius * 0.42);
  ctx.lineTo(cx + radius * 0.1, cy + radius * 0.12);
  ctx.lineTo(cx, cy + radius * 0.06);
  ctx.closePath();
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(cx, cy + radius * 0.42);
  ctx.lineTo(cx - radius * 0.1, cy - radius * 0.12);
  ctx.lineTo(cx, cy - radius * 0.06);
  ctx.closePath();
  ctx.fillStyle = metadata.palette.accent;
  ctx.fill();

  // Center dot
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.08, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #613); this canvas drawing runs offline or if that image fails to load.
function drawPalaceOfTheSun(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'palace-of-the-sun-bespoke');

  // Sun corona rays
  const rayCount = 12;
  ctx.beginPath();
  for (let i = 0; i < rayCount; i++) {
    const angle = (i / rayCount) * Math.PI * 2 - Math.PI / 2;
    const inner = radius * 0.55;
    const outer = radius * (i % 2 === 0 ? 1.0 : 0.75);
    if (i === 0) {
      ctx.moveTo(cx + Math.cos(angle) * inner, cy + Math.sin(angle) * inner);
    }
    ctx.lineTo(cx + Math.cos(angle) * outer, cy + Math.sin(angle) * outer);
    const nextAngle = ((i + 0.5) / rayCount) * Math.PI * 2 - Math.PI / 2;
    ctx.lineTo(cx + Math.cos(nextAngle) * inner, cy + Math.sin(nextAngle) * inner);
  }
  ctx.closePath();
  ctx.fillStyle = metadata.palette.accent;
  ctx.fill();

  // Central palace facade
  ctx.fillStyle = metadata.palette.base;
  ctx.fillRect(cx - radius * 0.28, cy - radius * 0.2, radius * 0.56, radius * 0.5);

  // Central disc
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.25, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #613); this canvas drawing runs offline or if that image fails to load.
function drawIronArsenal(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, metadata } = options;
  const r = options.radius;
  markBespoke(ctx, 'iron-arsenal-bespoke');

  // Star-fort silhouette (5-pointed star bastion)
  const pts = 5;
  const outerR = r;
  const innerR = r * 0.48;
  ctx.beginPath();
  for (let i = 0; i < pts * 2; i++) {
    const angle = (i / (pts * 2)) * Math.PI * 2 - Math.PI / 2;
    const dist = i % 2 === 0 ? outerR : innerR;
    const px = cx + Math.cos(angle) * dist;
    const py = cy + Math.sin(angle) * dist;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = metadata.palette.base;
  ctx.fill();
  ctx.strokeStyle = metadata.palette.accent;
  ctx.lineWidth = 2.5;
  ctx.stroke();

  // Cannon emblem in center
  ctx.fillStyle = metadata.palette.accent;
  ctx.fillRect(cx - r * 0.22, cy - r * 0.07, r * 0.44, r * 0.14);
  ctx.beginPath();
  ctx.arc(cx - r * 0.22, cy, r * 0.07, 0, Math.PI * 2);
  ctx.fill();

  // Glow center
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.12, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #613); this canvas drawing runs offline or if that image fails to load.
function drawMerchantAdmiralty(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, metadata } = options;
  const r = options.radius;
  markBespoke(ctx, 'merchant-admiralty-bespoke');

  // Compass rose / admiralty wheel
  const spokes = 8;
  ctx.strokeStyle = metadata.palette.accent;
  ctx.lineWidth = 3;
  for (let i = 0; i < spokes; i++) {
    const angle = (i / spokes) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(angle) * r * 0.18, cy + Math.sin(angle) * r * 0.18);
    ctx.lineTo(cx + Math.cos(angle) * r * 0.85, cy + Math.sin(angle) * r * 0.85);
    ctx.stroke();
  }

  // Outer ring
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.9, 0, Math.PI * 2);
  ctx.strokeStyle = metadata.palette.base;
  ctx.lineWidth = 4;
  ctx.stroke();

  // Ship silhouette in center
  ctx.fillStyle = metadata.palette.base;
  ctx.beginPath();
  ctx.moveTo(cx, cy - r * 0.22);
  ctx.lineTo(cx + r * 0.18, cy + r * 0.12);
  ctx.lineTo(cx - r * 0.18, cy + r * 0.12);
  ctx.closePath();
  ctx.fill();

  // Center glow
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.12, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #613); this canvas drawing runs offline or if that image fails to load.
function drawCrystalPalace(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  const r = radius;
  markBespoke(ctx, 'crystal-palace-bespoke');

  // Iron-rib barrel vault outline
  ctx.beginPath();
  ctx.ellipse(cx, cy, r * 0.85, r * 0.45, 0, Math.PI, 0);
  ctx.strokeStyle = metadata.palette.accent;
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = metadata.palette.base + 'cc';
  ctx.fill();

  // Glass pane grid — horizontal stripes
  for (let i = 0; i < 4; i++) {
    const y = cy - r * 0.35 + i * (r * 0.18);
    ctx.beginPath();
    ctx.moveTo(cx - r * 0.8, y);
    ctx.lineTo(cx + r * 0.8, y);
    ctx.strokeStyle = metadata.palette.accent + '88';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  // Iron rib verticals
  for (let i = -3; i <= 3; i++) {
    const x = cx + i * (r * 0.22);
    ctx.beginPath();
    ctx.moveTo(x, cy);
    ctx.quadraticCurveTo(x, cy - r * 0.2, cx, cy - r * 0.45);
    ctx.strokeStyle = metadata.palette.accent;
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // Central glow (light flooding through)
  ctx.beginPath();
  ctx.arc(cx, cy - r * 0.1, r * 0.18, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #613); this canvas drawing runs offline or if that image fails to load.
function drawSuezCanal(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  const r = radius;
  markBespoke(ctx, 'suez-canal-bespoke');

  // Canal waterway (vertical blue stripe)
  ctx.fillStyle = metadata.palette.glow + 'aa';
  ctx.fillRect(cx - r * 0.18, cy - r, r * 0.36, r * 2);

  // Desert banks either side
  ctx.fillStyle = metadata.palette.base;
  ctx.fillRect(cx - r, cy - r * 0.85, r * 0.76, r * 1.7);
  ctx.fillRect(cx + r * 0.18, cy - r * 0.85, r * 0.82, r * 1.7);

  // Lock gates (horizontal lines across canal)
  for (const yOff of [-r * 0.35, r * 0.2]) {
    ctx.fillStyle = metadata.palette.accent;
    ctx.fillRect(cx - r * 0.22, cy + yOff, r * 0.44, r * 0.08);
  }

  // Small steamship silhouette
  ctx.fillStyle = '#333';
  ctx.fillRect(cx - r * 0.1, cy - r * 0.12, r * 0.2, r * 0.06);
  ctx.fillRect(cx - r * 0.03, cy - r * 0.2, r * 0.06, r * 0.1);

  // Gold accent — wealth of trade
  ctx.beginPath();
  ctx.arc(cx, cy - r * 0.55, r * 0.1, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #613); this canvas drawing runs offline or if that image fails to load.
function drawContinentalCongress(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  const r = radius;
  markBespoke(ctx, 'continental-congress-bespoke');

  // Dome
  ctx.beginPath();
  ctx.arc(cx, cy - r * 0.15, r * 0.42, Math.PI, 0);
  ctx.closePath();
  ctx.fillStyle = metadata.palette.base;
  ctx.fill();
  ctx.strokeStyle = metadata.palette.accent;
  ctx.lineWidth = 2.5;
  ctx.stroke();

  // Lantern on dome
  ctx.beginPath();
  ctx.arc(cx, cy - r * 0.55, r * 0.1, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.accent;
  ctx.fill();

  // Columned portico
  ctx.fillStyle = metadata.palette.base;
  ctx.fillRect(cx - r * 0.5, cy - r * 0.15, r, r * 0.45);
  const colPositions = [-0.36, -0.18, 0, 0.18, 0.36];
  for (const xOff of colPositions) {
    ctx.fillStyle = metadata.palette.accent + 'aa';
    ctx.fillRect(cx + xOff * r - r * 0.04, cy - r * 0.15, r * 0.07, r * 0.45);
  }

  // Steps at base
  ctx.fillStyle = metadata.palette.accent + '66';
  ctx.fillRect(cx - r * 0.55, cy + r * 0.28, r * 1.1, r * 0.08);
  ctx.fillRect(cx - r * 0.6, cy + r * 0.35, r * 1.2, r * 0.06);

  // Central glow
  ctx.beginPath();
  ctx.arc(cx, cy - r * 0.05, r * 0.1, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #619); this canvas drawing runs offline or if that image fails to load.
function drawEiffelTower(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  const r = radius;
  markBespoke(ctx, 'eiffel-tower-bespoke');

  // Four leg arches (two visible from front)
  for (const xOff of [-0.32, 0.32]) {
    ctx.beginPath();
    ctx.moveTo(cx + xOff * r, cy + r * 0.4);
    ctx.quadraticCurveTo(cx + xOff * r * 0.5, cy + r * 0.05, cx, cy - r * 0.05);
    ctx.strokeStyle = metadata.palette.accent;
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  // Central shaft
  ctx.beginPath();
  ctx.moveTo(cx, cy - r * 0.05);
  ctx.lineTo(cx, cy - r * 0.8);
  ctx.strokeStyle = metadata.palette.accent;
  ctx.lineWidth = 4;
  ctx.stroke();

  // First platform
  ctx.fillStyle = metadata.palette.accent;
  ctx.fillRect(cx - r * 0.22, cy + r * 0.03, r * 0.44, r * 0.06);

  // Second platform
  ctx.fillRect(cx - r * 0.12, cy - r * 0.3, r * 0.24, r * 0.05);

  // Needle tip
  ctx.beginPath();
  ctx.moveTo(cx, cy - r * 0.8);
  ctx.lineTo(cx, cy - r * 1.0);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = 2;
  ctx.stroke();

  // Glow at apex
  ctx.beginPath();
  ctx.arc(cx, cy - r * 1.0, r * 0.06, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #619); this canvas drawing runs offline or if that image fails to load.
function drawBrooklynBridge(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  const r = radius;
  markBespoke(ctx, 'brooklyn-bridge-bespoke');

  // River
  ctx.fillStyle = metadata.palette.glow + '44';
  ctx.fillRect(cx - r, cy + r * 0.1, r * 2, r * 0.5);

  // Roadway (horizontal span)
  ctx.fillStyle = metadata.palette.base;
  ctx.fillRect(cx - r * 0.9, cy + r * 0.02, r * 1.8, r * 0.08);

  // Two Gothic towers
  for (const xOff of [-0.35, 0.35]) {
    // Tower body
    ctx.fillStyle = metadata.palette.base;
    ctx.fillRect(cx + xOff * r - r * 0.1, cy - r * 0.5, r * 0.2, r * 0.52);
    // Pointed arch opening
    ctx.beginPath();
    ctx.moveTo(cx + xOff * r - r * 0.07, cy - r * 0.1);
    ctx.quadraticCurveTo(cx + xOff * r, cy - r * 0.25, cx + xOff * r + r * 0.07, cy - r * 0.1);
    ctx.strokeStyle = metadata.palette.glow + 'aa';
    ctx.lineWidth = 2;
    ctx.stroke();
    // Tower top
    ctx.fillStyle = metadata.palette.accent;
    ctx.fillRect(cx + xOff * r - r * 0.1, cy - r * 0.6, r * 0.2, r * 0.1);
  }

  // Main suspension cables
  for (const xBase of [-0.35, 0.35]) {
    ctx.beginPath();
    ctx.moveTo(cx + xBase * r, cy - r * 0.5);
    ctx.quadraticCurveTo(cx, cy - r * 0.2, cx - xBase * r, cy - r * 0.5);
    ctx.strokeStyle = metadata.palette.accent;
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // Central glow
  ctx.beginPath();
  ctx.arc(cx, cy - r * 0.1, r * 0.08, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #619); this canvas drawing runs offline or if that image fails to load.
function drawTransSiberianRailway(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  const r = radius;
  markBespoke(ctx, 'trans-siberian-railway-bespoke');

  // Steppe ground plane
  ctx.fillStyle = metadata.palette.base;
  ctx.fillRect(cx - r, cy + r * 0.05, r * 2, r * 0.55);

  // Perspective rail lines
  for (const xOff of [-0.15, 0.15]) {
    ctx.beginPath();
    ctx.moveTo(cx + xOff * r, cy + r * 0.5);
    ctx.lineTo(cx + xOff * r * 0.12, cy - r * 0.4);
    ctx.strokeStyle = metadata.palette.accent;
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }

  // Rail ties (horizontal)
  for (let i = 0; i < 7; i++) {
    const t = i / 7;
    const y = cy + r * 0.5 - t * r * 0.9;
    const halfW = r * (0.15 - t * 0.12) + 0.01;
    ctx.fillStyle = metadata.palette.accent + 'cc';
    ctx.fillRect(cx - halfW, y, halfW * 2, r * 0.04);
  }

  // Locomotive silhouette (left of vanishing point)
  ctx.fillStyle = '#333';
  ctx.fillRect(cx - r * 0.35, cy - r * 0.25, r * 0.28, r * 0.14);
  ctx.beginPath();
  ctx.arc(cx - r * 0.22, cy - r * 0.11, r * 0.07, 0, Math.PI * 2);
  ctx.fill();
  // Smokestack
  ctx.fillRect(cx - r * 0.3, cy - r * 0.35, r * 0.06, r * 0.12);

  // Steam puff
  ctx.beginPath();
  ctx.arc(cx - r * 0.27, cy - r * 0.42, r * 0.08, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow + '55';
  ctx.fill();

  // Birch tree silhouettes
  for (const xOff of [-0.7, 0.7]) {
    ctx.fillStyle = metadata.palette.accent + '88';
    ctx.fillRect(cx + xOff * r - r * 0.03, cy - r * 0.2, r * 0.06, r * 0.35);
    ctx.beginPath();
    ctx.arc(cx + xOff * r, cy - r * 0.25, r * 0.1, 0, Math.PI * 2);
    ctx.fill();
  }

  // Distant glow (horizon)
  ctx.beginPath();
  ctx.arc(cx, cy - r * 0.4, r * 0.12, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow + '44';
  ctx.fill();
}


// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #619); this canvas drawing runs offline or if that image fails to load.
function drawPanamaCanal(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius: r, metadata } = options;
  markBespoke(ctx, 'panama-canal-bespoke');
  const sky = ctx.createLinearGradient(cx, cy - r, cx, cy);
  sky.addColorStop(0, '#1a3a5c');
  sky.addColorStop(1, '#2e7da8');
  ctx.fillStyle = sky;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  // Water channel
  ctx.fillStyle = '#1a6090';
  ctx.fillRect(cx - r * 0.18, cy - r * 0.85, r * 0.36, r * 1.7);
  // Canal lock walls
  ctx.fillStyle = metadata.palette.accent;
  ctx.fillRect(cx - r * 0.28, cy - r * 0.3, r * 0.1, r * 0.6);
  ctx.fillRect(cx + r * 0.18, cy - r * 0.3, r * 0.1, r * 0.6);
  // Ship silhouette
  ctx.fillStyle = '#1a2030';
  ctx.fillRect(cx - r * 0.14, cy - r * 0.15, r * 0.28, r * 0.12);
  ctx.fillRect(cx - r * 0.08, cy - r * 0.27, r * 0.04, r * 0.12);
  // Jungle banks
  for (let i = 0; i < 7; i++) {
    ctx.fillStyle = i % 2 === 0 ? '#2a5e20' : '#1e4a18';
    ctx.beginPath();
    ctx.arc(cx - r * 0.65 + i * r * 0.08, cy + r * 0.1, r * 0.12, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx + r * 0.35 + i * r * 0.08, cy + r * 0.1, r * 0.12, 0, Math.PI * 2);
    ctx.fill();
  }
  // Glow on water
  ctx.fillStyle = metadata.palette.glow + '44';
  ctx.fillRect(cx - r * 0.18, cy - r * 0.1, r * 0.36, r * 0.25);
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #619); this canvas drawing runs offline or if that image fails to load.
function drawEmpireStateBuilding(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius: r, metadata } = options;
  markBespoke(ctx, 'empire-state-building-bespoke');
  const sky = ctx.createLinearGradient(cx, cy - r, cx, cy);
  sky.addColorStop(0, '#1a1a2e');
  sky.addColorStop(0.5, '#c05020');
  sky.addColorStop(1, '#e07030');
  ctx.fillStyle = sky;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  // City grid silhouette
  ctx.fillStyle = '#101018';
  ctx.fillRect(cx - r, cy + r * 0.2, r * 2, r * 0.8);
  for (let i = -4; i <= 4; i++) {
    const h = r * (0.15 + Math.abs(i % 3) * 0.1);
    ctx.fillRect(cx + i * r * 0.22 - r * 0.08, cy + r * 0.2 - h, r * 0.14, h);
  }
  // Building setbacks (wide to narrow)
  const stepW = [r * 0.34, r * 0.26, r * 0.18, r * 0.12, r * 0.07];
  const stepH = [r * 0.55, r * 0.7, r * 0.82, r * 0.9, r * 0.96];
  for (let i = 0; i < stepW.length; i++) {
    ctx.fillStyle = i === 0 ? metadata.palette.accent : metadata.palette.base;
    ctx.fillRect(cx - requireIndex(stepW, i), cy + r * 0.2 - requireIndex(stepH, i), requireIndex(stepW, i) * 2, requireIndex(stepH, i));
  }
  // Mooring mast
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = r * 0.025;
  ctx.beginPath();
  ctx.moveTo(cx, cy + r * 0.2 - r * 0.96);
  ctx.lineTo(cx, cy + r * 0.2 - r * 1.18);
  ctx.stroke();
  ctx.fillStyle = metadata.palette.glow + 'cc';
  ctx.beginPath();
  ctx.arc(cx, cy + r * 0.2 - r * 1.18, r * 0.04, 0, Math.PI * 2);
  ctx.fill();
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #619); this canvas drawing runs offline or if that image fails to load.
function drawHooverDam(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius: r, metadata } = options;
  markBespoke(ctx, 'hoover-dam-bespoke');
  const sky = ctx.createLinearGradient(cx, cy - r, cx, cy);
  sky.addColorStop(0, '#1a1228');
  sky.addColorStop(0.6, '#c04810');
  sky.addColorStop(1, '#e06820');
  ctx.fillStyle = sky;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  // Reservoir
  ctx.fillStyle = '#1a4a6e';
  ctx.fillRect(cx - r, cy - r * 0.6, r * 2, r * 0.45);
  // Canyon walls
  ctx.fillStyle = metadata.palette.accent;
  ctx.beginPath();
  ctx.moveTo(cx - r, cy - r * 0.6);
  ctx.lineTo(cx - r * 0.32, cy - r * 0.6);
  ctx.lineTo(cx - r * 0.26, cy + r * 0.35);
  ctx.lineTo(cx - r, cy + r * 0.35);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(cx + r, cy - r * 0.6);
  ctx.lineTo(cx + r * 0.32, cy - r * 0.6);
  ctx.lineTo(cx + r * 0.26, cy + r * 0.35);
  ctx.lineTo(cx + r, cy + r * 0.35);
  ctx.fill();
  // Dam face
  ctx.fillStyle = metadata.palette.base;
  ctx.beginPath();
  ctx.moveTo(cx - r * 0.32, cy - r * 0.6);
  ctx.lineTo(cx + r * 0.32, cy - r * 0.6);
  ctx.lineTo(cx + r * 0.26, cy + r * 0.35);
  ctx.lineTo(cx - r * 0.26, cy + r * 0.35);
  ctx.fill();
  // Penstock tubes
  for (let i = -1; i <= 1; i++) {
    ctx.strokeStyle = metadata.palette.glow + '88';
    ctx.lineWidth = r * 0.03;
    ctx.beginPath();
    ctx.moveTo(cx + i * r * 0.12, cy - r * 0.05);
    ctx.lineTo(cx + i * r * 0.12, cy + r * 0.35);
    ctx.stroke();
  }
  // Churning water below
  ctx.fillStyle = '#7ab8d8';
  ctx.globalAlpha = 0.5;
  ctx.fillRect(cx - r * 0.28, cy + r * 0.35, r * 0.56, r * 0.2);
  ctx.globalAlpha = 1;
}

// Fallback only: production art is public/images/wonders/art/ (src/application/view-models/legendary-wonder-art.ts, #619); this canvas drawing runs offline or if that image fails to load.
function drawWrightFlyer(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius: r, metadata } = options;
  markBespoke(ctx, 'wright-flyer-bespoke');
  // Sky
  const sky = ctx.createLinearGradient(cx, cy - r, cx, cy + r * 0.1);
  sky.addColorStop(0, '#b0d8f8');
  sky.addColorStop(1, '#e8f4ff');
  ctx.fillStyle = sky;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  // Sandy ground
  ctx.fillStyle = '#d4b878';
  ctx.fillRect(cx - r, cy + r * 0.1, r * 2, r * 0.9);
  // Launch rail
  ctx.strokeStyle = '#5a4a30';
  ctx.lineWidth = r * 0.04;
  ctx.beginPath();
  ctx.moveTo(cx - r * 0.7, cy + r * 0.08);
  ctx.lineTo(cx + r * 0.7, cy + r * 0.08);
  ctx.stroke();
  // Fuselage
  ctx.fillStyle = metadata.palette.accent;
  ctx.fillRect(cx - r * 0.12, cy - r * 0.12, r * 0.32, r * 0.1);
  // Lower wing
  ctx.fillStyle = metadata.palette.base;
  ctx.fillRect(cx - r * 0.5, cy - r * 0.06, r, r * 0.05);
  // Upper wing
  ctx.fillRect(cx - r * 0.42, cy - r * 0.22, r * 0.85, r * 0.05);
  // Vertical struts
  ctx.strokeStyle = metadata.palette.accent;
  ctx.lineWidth = r * 0.02;
  ctx.beginPath();
  ctx.moveTo(cx - r * 0.28, cy - r * 0.06);
  ctx.lineTo(cx - r * 0.24, cy - r * 0.22);
  ctx.moveTo(cx + r * 0.28, cy - r * 0.06);
  ctx.lineTo(cx + r * 0.22, cy - r * 0.22);
  ctx.stroke();
  // Observer silhouettes
  ctx.fillStyle = '#3a2a1a';
  ctx.beginPath();
  ctx.ellipse(cx - r * 0.7, cy + r * 0.06, r * 0.05, r * 0.1, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(cx + r * 0.72, cy + r * 0.06, r * 0.04, r * 0.09, 0, 0, Math.PI * 2);
  ctx.fill();
}

function drawUnitedNations(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius: r } = options;

  // Gradient sky
  const sky = ctx.createLinearGradient(cx - r, cy - r, cx - r, cy + r);
  sky.addColorStop(0, '#0d1f3c');
  sky.addColorStop(1, '#1e3a6e');
  ctx.fillStyle = sky;
  ctx.beginPath();
  ctx.ellipse(cx, cy, r, r * 0.9, 0, 0, Math.PI * 2);
  ctx.fill();

  // UN Secretariat glass tower (tall slab, right of centre)
  const towerX = cx + r * 0.08;
  const towerTop = cy - r * 0.55;
  const towerW = r * 0.28;
  const towerH = r * 0.75;
  ctx.fillStyle = '#c8dff0';
  ctx.fillRect(towerX - towerW / 2, towerTop, towerW, towerH);
  ctx.strokeStyle = '#6090b0';
  ctx.lineWidth = r * 0.012;
  for (let row = 0; row < 8; row++) {
    const y = towerTop + (towerH / 8) * row;
    ctx.beginPath();
    ctx.moveTo(towerX - towerW / 2, y);
    ctx.lineTo(towerX + towerW / 2, y);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(towerX, towerTop);
  ctx.lineTo(towerX, towerTop + towerH);
  ctx.stroke();
  ctx.fillStyle = '#a0b8cc';
  ctx.fillRect(towerX - towerW / 2 - r * 0.05, towerTop + towerH - r * 0.06, towerW + r * 0.1, r * 0.06);

  // Globe on pedestal (left of centre)
  const gx = cx - r * 0.2;
  const gy = cy + r * 0.05;
  const gr = r * 0.28;
  const globeGrad = ctx.createRadialGradient(gx - gr * 0.2, gy - gr * 0.2, gr * 0.1, gx, gy, gr);
  globeGrad.addColorStop(0, '#2060a8');
  globeGrad.addColorStop(1, '#0d2b5e');
  ctx.fillStyle = globeGrad;
  ctx.beginPath();
  ctx.arc(gx, gy, gr, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#4090d0';
  ctx.lineWidth = r * 0.018;
  ctx.stroke();
  ctx.lineWidth = r * 0.012;
  for (const frac of [-0.5, 0, 0.5]) {
    const latY = gy + gr * frac;
    const hw = Math.sqrt(Math.max(0, gr * gr - (gr * frac) * (gr * frac)));
    ctx.beginPath();
    ctx.moveTo(gx - hw, latY);
    ctx.lineTo(gx + hw, latY);
    ctx.stroke();
  }
  ctx.save();
  ctx.translate(gx, gy);
  for (const xScale of [0.35, 0.7]) {
    ctx.beginPath();
    ctx.ellipse(0, 0, gr * xScale, gr, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
  // golden aura ring
  ctx.strokeStyle = '#d4a13c';
  ctx.lineWidth = r * 0.03;
  ctx.beginPath();
  ctx.arc(gx, gy, gr + r * 0.05, 0, Math.PI * 2);
  ctx.stroke();
  // pedestal
  ctx.fillStyle = '#8a9aaa';
  ctx.fillRect(gx - r * 0.08, gy + gr, r * 0.16, r * 0.12);
  ctx.fillRect(gx - r * 0.12, gy + gr + r * 0.12, r * 0.24, r * 0.04);

  // Flagpoles fanned across the base
  const flagY = cy + r * 0.32;
  const flagColors = ['#4080c0', '#c0d8f0', '#4080c0', '#c0d8f0', '#4080c0'];
  for (let i = 0; i < 5; i++) {
    const fx = cx - r * 0.55 + i * r * 0.28;
    ctx.strokeStyle = '#8898a8';
    ctx.lineWidth = r * 0.015;
    ctx.beginPath();
    ctx.moveTo(fx, flagY);
    ctx.lineTo(fx, flagY - r * 0.22);
    ctx.stroke();
    ctx.fillStyle = requireIndex(flagColors, i);
    ctx.fillRect(fx, flagY - r * 0.22, r * 0.11, r * 0.07);
  }

  // Olive branches framing the globe
  ctx.strokeStyle = '#6a8a40';
  ctx.lineWidth = r * 0.02;
  ctx.beginPath();
  ctx.arc(gx, gy, gr + r * 0.18, Math.PI * 0.6, Math.PI * 1.0);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(gx, gy, gr + r * 0.18, Math.PI * 0, Math.PI * 0.4);
  ctx.stroke();
  ctx.fillStyle = '#6a8a40';
  for (let a = 0.65; a <= 0.95; a += 0.1) {
    ctx.beginPath();
    ctx.arc(gx + (gr + r * 0.18) * Math.cos(Math.PI * a), gy + (gr + r * 0.18) * Math.sin(Math.PI * a), r * 0.025, 0, Math.PI * 2);
    ctx.fill();
  }
  for (let a = 0.05; a <= 0.35; a += 0.1) {
    ctx.beginPath();
    ctx.arc(gx + (gr + r * 0.18) * Math.cos(Math.PI * a), gy + (gr + r * 0.18) * Math.sin(Math.PI * a), r * 0.025, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawApolloProgram(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius: r } = options;
  markBespoke(ctx, 'apollo-program-bespoke');

  // Deep space background
  const space = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
  space.addColorStop(0, '#0a0a20');
  space.addColorStop(1, '#000008');
  ctx.fillStyle = space;
  ctx.beginPath();
  ctx.ellipse(cx, cy, r, r * 0.9, 0, 0, Math.PI * 2);
  ctx.fill();

  // Stars scattered across the background
  ctx.fillStyle = '#ffffff';
  const starPositions = [[-0.6,-0.65],[0.55,-0.7],[-0.4,-0.5],[0.3,-0.55],[-0.7,-0.2],[0.65,-0.3],
    [-0.5, 0.1],[0.7,0.05],[-0.35,-0.75],[0.5,-0.2],[0.15,-0.7],[-0.75,-0.45]] as const;
  for (const [sx, sy] of starPositions) {
    ctx.beginPath();
    ctx.arc(cx + sx * r, cy + sy * r, r * 0.012, 0, Math.PI * 2);
    ctx.fill();
  }

  // Moon surface (lower left quadrant) — grey crater-pocked disc
  const moonX = cx - r * 0.32;
  const moonY = cy + r * 0.25;
  const moonR = r * 0.38;
  const moonGrad = ctx.createRadialGradient(moonX - moonR * 0.2, moonY - moonR * 0.25, moonR * 0.1, moonX, moonY, moonR);
  moonGrad.addColorStop(0, '#c8c8c0');
  moonGrad.addColorStop(0.6, '#9898a0');
  moonGrad.addColorStop(1, '#606068');
  ctx.fillStyle = moonGrad;
  ctx.beginPath();
  ctx.arc(moonX, moonY, moonR, 0, Math.PI * 2);
  ctx.fill();
  // crater rings
  ctx.strokeStyle = '#808088';
  ctx.lineWidth = r * 0.012;
  for (const [kx, ky, kr] of [[-0.08, 0.08, 0.07],[ 0.15,-0.1, 0.05],[-0.18,-0.1, 0.04]] as const) {
    ctx.beginPath();
    ctx.arc(moonX + kx * moonR * 2, moonY + ky * moonR * 2, kr * moonR * 2, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Saturn V rocket on the right — tall, white, multi-stage
  const rocketCX = cx + r * 0.38;
  const rocketBase = cy + r * 0.6;
  const rocketH = r * 1.05;
  const rocketW = r * 0.14;
  // S-IC booster (bottom stage, widest)
  ctx.fillStyle = '#e8e8e8';
  ctx.fillRect(rocketCX - rocketW * 0.7, rocketBase - rocketH * 0.42, rocketW * 1.4, rocketH * 0.42);
  // S-II stage (middle)
  ctx.fillStyle = '#f0f0f0';
  ctx.fillRect(rocketCX - rocketW * 0.55, rocketBase - rocketH * 0.72, rocketW * 1.1, rocketH * 0.3);
  // S-IVB stage (upper)
  ctx.fillStyle = '#f8f8f8';
  ctx.fillRect(rocketCX - rocketW * 0.45, rocketBase - rocketH * 0.9, rocketW * 0.9, rocketH * 0.18);
  // Service Module
  ctx.fillStyle = '#d0d8e8';
  ctx.fillRect(rocketCX - rocketW * 0.35, rocketBase - rocketH * 1.0, rocketW * 0.7, rocketH * 0.1);
  // Command Module cone
  ctx.fillStyle = '#c0b870';
  ctx.beginPath();
  ctx.moveTo(rocketCX - rocketW * 0.28, rocketBase - rocketH);
  ctx.lineTo(rocketCX + rocketW * 0.28, rocketBase - rocketH);
  ctx.lineTo(rocketCX, rocketBase - rocketH * 1.1);
  ctx.closePath();
  ctx.fill();
  // Escape tower atop cone
  ctx.strokeStyle = '#c0b870';
  ctx.lineWidth = r * 0.02;
  ctx.beginPath();
  ctx.moveTo(rocketCX, rocketBase - rocketH * 1.1);
  ctx.lineTo(rocketCX, rocketBase - rocketH * 1.2);
  ctx.stroke();
  // Stage separation bands
  ctx.fillStyle = '#404050';
  ctx.fillRect(rocketCX - rocketW * 0.7, rocketBase - rocketH * 0.42 - r * 0.015, rocketW * 1.4, r * 0.015);
  ctx.fillRect(rocketCX - rocketW * 0.55, rocketBase - rocketH * 0.72 - r * 0.012, rocketW * 1.1, r * 0.012);
  // F-1 engine nozzles at base
  ctx.fillStyle = '#b0a898';
  for (let i = -1; i <= 1; i++) {
    ctx.beginPath();
    ctx.moveTo(rocketCX + i * rocketW * 0.4 - rocketW * 0.12, rocketBase - r * 0.04);
    ctx.lineTo(rocketCX + i * rocketW * 0.4 + rocketW * 0.12, rocketBase - r * 0.04);
    ctx.lineTo(rocketCX + i * rocketW * 0.4 + rocketW * 0.15, rocketBase);
    ctx.lineTo(rocketCX + i * rocketW * 0.4 - rocketW * 0.15, rocketBase);
    ctx.closePath();
    ctx.fill();
  }
  // Launch flame plume
  const flame = ctx.createLinearGradient(rocketCX, rocketBase, rocketCX, rocketBase + r * 0.3);
  flame.addColorStop(0, '#ffffc0');
  flame.addColorStop(0.4, '#ff8000');
  flame.addColorStop(1, 'rgba(255,60,0,0)');
  ctx.fillStyle = flame;
  ctx.beginPath();
  ctx.moveTo(rocketCX - rocketW * 0.5, rocketBase);
  ctx.lineTo(rocketCX + rocketW * 0.5, rocketBase);
  ctx.lineTo(rocketCX + rocketW * 0.25, rocketBase + r * 0.3);
  ctx.lineTo(rocketCX - rocketW * 0.25, rocketBase + r * 0.3);
  ctx.closePath();
  ctx.fill();

  // Footprint on moon surface — Neil Armstrong's boot print silhouette
  const fpX = moonX + r * 0.05;
  const fpY = moonY + moonR * 0.4;
  ctx.fillStyle = '#707078';
  ctx.beginPath();
  ctx.ellipse(fpX, fpY, r * 0.065, r * 0.032, 0.1, 0, Math.PI * 2);
  ctx.fill();

  // "APOLLO" text label at bottom
  ctx.fillStyle = '#c8c8c0';
  ctx.font = `bold ${r * 0.085}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.fillText('APOLLO', cx, cy + r * 0.82);
  ctx.textAlign = 'left';
}

function drawOpenIntelligenceCommons(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'open-intelligence-commons-bespoke');
  ctx.strokeStyle = metadata.palette.glow;
  ctx.fillStyle = metadata.palette.accent;
  ctx.lineWidth = Math.max(1, radius * 0.055);
  const nodes = [
    [cx, cy - radius * 0.55], [cx - radius * 0.5, cy - radius * 0.05],
    [cx + radius * 0.5, cy - radius * 0.05], [cx, cy + radius * 0.5],
  ] as const;
  for (const [x, y] of nodes) {
    ctx.beginPath();
    ctx.arc(x, y, radius * 0.13, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.strokeStyle = metadata.palette.base;
  for (let index = 0; index < nodes.length; index += 1) {
    const [fromX, fromY] = requireIndex(nodes, index);
    const [toX, toY] = requireIndex(nodes, (index + 1) % nodes.length);
    ctx.beginPath();
    ctx.moveTo(fromX, fromY);
    ctx.lineTo(toX, toY);
    ctx.stroke();
  }
  ctx.fillStyle = metadata.palette.glow;
  ctx.font = `bold ${radius * 0.12}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.fillText('OPEN', cx, cy + radius * 0.08);
  ctx.textAlign = 'left';
}

function drawLunarGateway(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata } = options;
  markBespoke(ctx, 'lunar-gateway-bespoke');
  ctx.fillStyle = metadata.palette.base;
  ctx.beginPath();
  ctx.arc(cx + radius * 0.28, cy - radius * 0.18, radius * 0.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, radius * 0.06);
  ctx.beginPath();
  ctx.arc(cx - radius * 0.12, cy + radius * 0.12, radius * 0.43, Math.PI * 1.1, Math.PI * 1.9);
  ctx.stroke();
  ctx.strokeStyle = metadata.palette.accent;
  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.12, cy - radius * 0.2);
  ctx.lineTo(cx - radius * 0.12, cy + radius * 0.58);
  ctx.moveTo(cx - radius * 0.34, cy + radius * 0.1);
  ctx.lineTo(cx + radius * 0.1, cy + radius * 0.1);
  ctx.stroke();
  ctx.fillStyle = metadata.palette.glow;
  ctx.beginPath();
  ctx.arc(cx - radius * 0.12, cy - radius * 0.2, radius * 0.09, 0, Math.PI * 2);
  ctx.fill();
}

function fillLandmarkRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  color: string,
): void {
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.fillStyle = color;
  ctx.fill();
}

function drawTerracottaArmy(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata, reducedMotion, nowMs } = options;
  markBespoke(ctx, 'terracotta-army-bespoke');
  const r = radius;
  const wallY = cy + r * 0.2;

  fillLandmarkRect(ctx, cx - r * 0.78, wallY, r * 1.56, r * 0.34, metadata.palette.base);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, r * 0.04);
  ctx.beginPath();
  ctx.moveTo(cx - r * 0.78, wallY);
  ctx.lineTo(cx + r * 0.78, wallY);
  ctx.stroke();

  const ranks = [
    { y: cy + r * 0.12, offset: -0.52, count: 4 },
    { y: cy - r * 0.08, offset: -0.42, count: 5 },
    { y: cy - r * 0.28, offset: -0.3, count: 4 },
  ] as const;
  for (const rank of ranks) {
    for (let index = 0; index < rank.count; index += 1) {
      const x = cx + r * (rank.offset + index * 0.28);
      ctx.beginPath();
      ctx.arc(x, rank.y, r * 0.075, 0, Math.PI * 2);
      ctx.fillStyle = metadata.palette.accent;
      ctx.fill();
      ctx.strokeStyle = metadata.palette.glow;
      ctx.lineWidth = Math.max(1, r * 0.025);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x + r * 0.09, rank.y + r * 0.12);
      ctx.lineTo(x + r * 0.09, rank.y - r * 0.16);
      ctx.strokeStyle = metadata.palette.base;
      ctx.stroke();
    }
  }

  if (!reducedMotion) markTimeVaryingPaint();
  const glintX = cx + (reducedMotion ? r * 0.46 : Math.sin(nowMs / 700) * r * 0.46);
  ctx.beginPath();
  ctx.arc(glintX, cy - r * 0.44, r * 0.045, 0, Math.PI * 2);
  ctx.fillStyle = metadata.palette.glow;
  ctx.fill();
}

function drawCracDesChevaliers(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata, reducedMotion, nowMs } = options;
  markBespoke(ctx, 'crac-des-chevaliers-bespoke');
  const r = radius;

  fillLandmarkRect(ctx, cx - r * 0.8, cy + r * 0.12, r * 1.6, r * 0.38, metadata.palette.base);
  fillLandmarkRect(ctx, cx - r * 0.62, cy - r * 0.1, r * 1.24, r * 0.25, metadata.palette.accent);
  fillLandmarkRect(ctx, cx - r * 0.72, cy - r * 0.34, r * 0.28, r * 0.48, metadata.palette.base);
  fillLandmarkRect(ctx, cx + r * 0.44, cy - r * 0.34, r * 0.28, r * 0.48, metadata.palette.base);
  fillLandmarkRect(ctx, cx - r * 0.2, cy - r * 0.46, r * 0.4, r * 0.38, metadata.palette.base);

  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, r * 0.04);
  for (const y of [cy + r * 0.12, cy - r * 0.1]) {
    ctx.beginPath();
    ctx.moveTo(cx - r * 0.8, y);
    ctx.lineTo(cx + r * 0.8, y);
    ctx.stroke();
  }

  const flagY = cy - r * 0.57;
  if (!reducedMotion) markTimeVaryingPaint();
  const flutter = reducedMotion ? r * 0.1 : r * (0.1 + Math.sin(nowMs / 600) * 0.04);
  ctx.beginPath();
  ctx.moveTo(cx, cy - r * 0.08);
  ctx.lineTo(cx, flagY);
  ctx.lineTo(cx + flutter, flagY + r * 0.06);
  ctx.lineTo(cx, flagY + r * 0.12);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, r * 0.035);
  ctx.stroke();
}

function drawNorad(options: LegendaryWonderBespokeDrawOptions): void {
  const { ctx, cx, cy, radius, metadata, reducedMotion, nowMs } = options;
  markBespoke(ctx, 'norad-bespoke');
  const r = radius;
  const dishX = cx - r * 0.12;
  const dishY = cy - r * 0.06;

  fillLandmarkRect(ctx, cx - r * 0.74, cy + r * 0.16, r * 1.48, r * 0.34, metadata.palette.base);
  fillLandmarkRect(ctx, cx + r * 0.3, cy - r * 0.42, r * 0.08, r * 0.62, metadata.palette.accent);
  ctx.beginPath();
  ctx.arc(dishX, dishY, r * 0.34, Math.PI * 1.08, Math.PI * 1.92);
  ctx.strokeStyle = metadata.palette.accent;
  ctx.lineWidth = Math.max(1, r * 0.075);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(dishX, dishY + r * 0.1);
  ctx.lineTo(dishX + r * 0.13, dishY + r * 0.36);
  ctx.strokeStyle = metadata.palette.glow;
  ctx.lineWidth = Math.max(1, r * 0.035);
  ctx.stroke();

  for (const radiusFactor of [0.42, 0.58, 0.74]) {
    ctx.beginPath();
    ctx.arc(dishX + r * 0.12, dishY - r * 0.1, r * radiusFactor, Math.PI * 1.56, Math.PI * 1.9);
    ctx.strokeStyle = metadata.palette.glow;
    ctx.lineWidth = Math.max(1, r * 0.025);
    ctx.stroke();
  }

  if (!reducedMotion) markTimeVaryingPaint();
  const sweepAngle = reducedMotion ? Math.PI * 1.73 : Math.PI * (1.55 + ((nowMs / 1800) % 0.36));
  ctx.beginPath();
  ctx.moveTo(dishX + r * 0.12, dishY - r * 0.1);
  ctx.lineTo(
    dishX + r * 0.12 + Math.cos(sweepAngle) * r * 0.68,
    dishY - r * 0.1 + Math.sin(sweepAngle) * r * 0.68,
  );
  ctx.strokeStyle = metadata.palette.accent;
  ctx.lineWidth = Math.max(1, r * 0.035);
  ctx.stroke();
}
