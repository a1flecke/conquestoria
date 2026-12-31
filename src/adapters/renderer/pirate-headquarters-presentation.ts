import type {
  PirateHeadquartersMapEntity,
  PirateHeadquartersMapPresentation,
  RenderMapMeta,
} from '@/application/view-models/map-render-view.types';
import { hexToPixel } from '@/kernel/hex-utils';
import { getHorizontalWrapRenderCoords } from '@/adapters/renderer/wrap-rendering';
import type { Camera } from '@/application/view-models/camera';
import { spriteCache } from '@/adapters/renderer/sprites/sprite-loader';
import type { PirateHeadquartersSpriteId } from '@/adapters/renderer/sprites/sprite-catalog';
import type { SpriteEntity } from '@/adapters/renderer/sprite-overlay';
import type { PirateSpriteStateController } from '@/adapters/renderer/pirate-sprite-state';

export type {
  PirateHeadquartersMapEntity,
  PirateHeadquartersMapPresentation,
};

export function getPirateHeadquartersSpriteId(
  entity: Pick<PirateHeadquartersMapEntity, 'subtype' | 'stage'>,
): PirateHeadquartersSpriteId {
  const kind = entity.subtype === 'coastal-enclave' ? 'enclave' : 'flotilla';
  const clamped = Math.min(5, entity.stage);
  const stage = kind === 'flotilla' ? Math.max(2, clamped) : clamped;
  return `pirate_${kind}_stage_${stage}` as PirateHeadquartersSpriteId;
}

export function buildPirateHeadquartersSpriteEntities(
  entities: readonly PirateHeadquartersMapEntity[],
  controller: PirateSpriteStateController,
  nowMs: number,
): SpriteEntity[] {
  return entities.map(entity => {
    const visual = controller.resolve(entity.id, {
      mode: entity.behaviorMode,
      damage: entity.damage,
      tier: entity.tier,
      stage: entity.stage,
    }, nowMs);
    return {
      id: entity.id,
      kind: 'landmark',
      subtype: getPirateHeadquartersSpriteId(entity),
      coord: entity.coord,
      state: visual.state,
      faction: 'pirates',
      damage: visual.damage,
      selected: entity.selected,
      tier: visual.tier,
      stage: visual.stage,
      mode: visual.mode,
    };
  });
}

export function drawPirateHeadquartersMapPresentation(
  ctx: CanvasRenderingContext2D,
  presentation: PirateHeadquartersMapPresentation,
  camera: Camera,
  map: Pick<RenderMapMeta, 'width' | 'wrapsHorizontally'>,
  domActiveIds: ReadonlySet<string> = new Set(),
): void {
  for (const region of presentation.regions) {
    const renderCoords = map.wrapsHorizontally
      ? getHorizontalWrapRenderCoords(region.center, map.width, camera)
      : [region.center];
    for (const coord of renderCoords) {
      const pixel = hexToPixel(coord, camera.hexSize);
      const screen = camera.worldToScreen(pixel.x, pixel.y);
      const radius = camera.hexSize * camera.zoom * Math.max(1.5, region.radius * 1.25);
      ctx.save();
      ctx.beginPath();
      ctx.setLineDash([8, 6]);
      ctx.strokeStyle = region.selected ? 'rgba(244, 196, 96, 0.9)' : 'rgba(190, 80, 70, 0.55)';
      ctx.fillStyle = 'rgba(120, 25, 35, 0.08)';
      ctx.lineWidth = region.selected ? 3 : 2;
      ctx.arc(screen.x, screen.y, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  for (const entity of presentation.entities) {
    if (domActiveIds.has(entity.id)) continue;
    const renderCoords = map.wrapsHorizontally
      ? getHorizontalWrapRenderCoords(entity.coord, map.width, camera)
      : [entity.coord];
    for (const coord of renderCoords) {
      const pixel = hexToPixel(coord, camera.hexSize);
      const screen = camera.worldToScreen(pixel.x, pixel.y);
      const size = camera.hexSize * camera.zoom * 0.7;
      const image = spriteCache.getLandmark(getPirateHeadquartersSpriteId(entity));
      if (image) {
        const imageSize = camera.hexSize * camera.zoom * 2.2;
        ctx.save();
        ctx.globalAlpha = entity.mode === 'current' ? 1 : 0.55;
        ctx.drawImage(image, screen.x - imageSize / 2, screen.y - imageSize / 2, imageSize, imageSize);
        ctx.restore();
        continue;
      }
      ctx.save();
      ctx.globalAlpha = entity.mode === 'current' ? 1 : 0.55;
      ctx.translate(screen.x, screen.y);
      ctx.fillStyle = entity.damage >= 3 ? '#5f151b' : '#8b2635';
      ctx.strokeStyle = entity.selected ? '#f4c460' : '#d6a14a';
      ctx.lineWidth = entity.selected ? 4 : 2;
      ctx.beginPath();
      ctx.moveTo(0, -size);
      ctx.lineTo(size, 0);
      ctx.lineTo(0, size);
      ctx.lineTo(-size, 0);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#f8e6c2';
      ctx.font = `bold ${Math.max(10, Math.round(size * 0.55))}px system-ui`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(entity.subtype === 'deep-sea-flotilla' ? '⚓' : '☠️', 0, 1);
      ctx.restore();
    }
  }
}
