import type { UnitType } from '@/core/types/unit-type';
import type { HexCoord } from '@/kernel/hex';
import { hexKey } from '@/kernel/hex-utils';
import { isPirateOwner } from '@/kernel/owner-kind';
import type {
  MapRenderView,
  PirateHeadquartersMapEntity,
  RenderCombatPresentation,
} from '@/application/view-models/map-render-view.types';
import { hasPngDeathClip } from './sprites/png/png-sprite-catalog';
import { DEATH_STATE_MS, type PirateSpriteStateController } from './pirate-sprite-state';
import { getMovementAnimationPosition, type UnitMovementAnimation } from './unit-movement-animation';
import { resolveUnitVisual } from './unit-visual-resolver';
import type { SpriteEntity } from './sprite-overlay';
import {
  buildUnitMapPresentations,
  getDamage,
  getFactionFromLookup,
} from './unit-map-presentation';
import { clamp } from '@/kernel/compare';
import type { Camera } from '@/application/view-models/camera';
import { spriteCache } from './sprites/sprite-loader';
import { LOD_SPRITE_ZOOM_THRESHOLD } from './sprites/sprite-system';
import { drawUnitGlyph } from './unit-renderer';
import { getHexViewportCopies } from './wrap-rendering';

/** A shape cue so ZOC destinations remain distinct without relying on amber alone. */
export function drawZoneOfControlChevrons(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
): void {
  ctx.save();
  ctx.strokeStyle = '#fff0a8';
  ctx.lineWidth = Math.max(1.5, size * 0.045);
  ctx.lineCap = 'round';
  for (const offset of [-0.18, 0, 0.18]) {
    const chevronY = y + offset * size;
    ctx.beginPath();
    ctx.moveTo(x - size * 0.16, chevronY - size * 0.07);
    ctx.lineTo(x, chevronY + size * 0.07);
    ctx.lineTo(x + size * 0.16, chevronY - size * 0.07);
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Builds DOM SpriteEntity records strictly from projected `MapRenderView` units (#2472).
 * Mutates `pirateSpriteState` on read to prune expired transients; call once per frame.
 */
export function buildUnitEntities(
  view: Pick<MapRenderView, 'viewerId' | 'units'>,
  movingUnitIds: ReadonlySet<string>,
  selectedUnitId: string | null = null,
  pirateSpriteState: PirateSpriteStateController,
  nowMs: number,
): SpriteEntity[] {
  return buildUnitMapPresentations(
    view,
    movingUnitIds,
    selectedUnitId,
  ).map(presentation => {
    const pirateConfig = presentation.leadUnit.pirateSprite;
    const visual = pirateConfig
      ? pirateSpriteState.resolve(presentation.leadUnitId, {
          mode: pirateConfig.mode,
          damage: presentation.leadUnit.damage,
          tier: pirateConfig.tier,
          stage: pirateConfig.stage,
        }, nowMs)
      : null;
    const combatState = visual?.state
      ?? pirateSpriteState.resolveTransientState(presentation.leadUnitId, nowMs);
    const entityState = combatState === 'idle' && presentation.leadUnit.isWorking ? 'work' as const : combatState;
    return {
      id: presentation.leadUnitId,
      memberIds: presentation.memberIds,
      kind: 'unit' as const,
      subtype: presentation.leadUnit.type,
      coord: presentation.coord,
      state: entityState,
      stateEpoch: combatState === 'idle' ? 0 : pirateSpriteState.resolveTransientEpoch(presentation.leadUnitId, nowMs),
      faction: presentation.faction,
      damage: visual?.damage ?? presentation.damage,
      stackCount: presentation.stackCount,
      selected: presentation.isSelected,
      health: presentation.leadUnit.health,
      fortified: presentation.leadUnit.isFortified,
      roleMarker: presentation.roleMarker,
      anchorOffsetFactor: presentation.anchorOffsetFactor,
      civId: presentation.leadUnit.owner,
      ...(visual ? { mode: visual.mode, tier: visual.tier, stage: visual.stage } : {}),
    };
  });
}

type TimedMovementAnimation = UnitMovementAnimation & {
  startTime: number;
  detachedFromState?: boolean;
};

export function buildMovingUnitEntities(
  view: Pick<MapRenderView, 'units' | 'tiles' | 'colorLookup' | 'factionLookup'>,
  animations: TimedMovementAnimation[],
  currentTimeMs: number,
): SpriteEntity[] {
  return animations.flatMap(animation => {
    if (view.tiles[hexKey(animation.to)]?.visibility !== 'visible') return [];
    const projectedUnit = view.units[animation.unit.id];
    if (!animation.detachedFromState && (!projectedUnit || projectedUnit.owner !== animation.unit.owner)) {
      return [];
    }
    const progress = animation.duration <= 0
      ? 1
      : clamp((currentTimeMs - animation.startTime) / animation.duration, 0, 1);
    const frame = getMovementAnimationPosition(animation, progress);
    const unit = projectedUnit ?? animation.unit;
    const visual = resolveUnitVisual(unit, view.colorLookup, frame.motion);
    return [{
      id: unit.id,
      memberIds: [unit.id],
      kind: 'unit' as const,
      subtype: unit.type,
      coord: frame.coord,
      state: 'walk' as const,
      faction: projectedUnit?.faction ?? getFactionFromLookup(view.factionLookup, unit.owner),
      damage: getDamage(unit) as 0 | 1 | 2 | 3,
      stackCount: 1,
      health: unit.health,
      fortified: Boolean(unit.isFortified),
      roleMarker: visual.roleMarker,
      civId: unit.owner,
    }];
  });
}

export function drawUnitMovementAnimations(
  ctx: CanvasRenderingContext2D,
  view: Pick<MapRenderView, 'map' | 'tiles' | 'colorLookup'>,
  camera: Camera,
  animations: readonly TimedMovementAnimation[],
  now: number,
  overlayActiveIds: ReadonlySet<string>,
): void {
  for (const animation of animations) {
    if (!view.tiles[hexKey(animation.to)]) continue;
    const elapsed = now - animation.startTime;
    const progress = animation.duration <= 0
      ? 1
      : Math.min(1, Math.max(0, elapsed / animation.duration));
    const frame = getMovementAnimationPosition(animation, progress);
    const visual = resolveUnitVisual(animation.unit, view.colorLookup, frame.motion);
    const useSprites = camera.zoom >= LOD_SPRITE_ZOOM_THRESHOLD;
    const sprite = useSprites
      ? spriteCache.getUnitMotion(animation.unit.type, visual.spriteOwnerId, frame.motion, getDamage(animation.unit))
      : null;
    if (overlayActiveIds.has(animation.unit.id)) continue;
    for (const { x, y } of getHexViewportCopies(view.map, camera, frame.coord)) {
      drawUnitGlyph(ctx, animation.unit, x, y, camera.hexSize * camera.zoom, view.colorLookup, {
        stackSize: 1,
        stackIndex: 0,
        motion: frame.motion,
        useSprites,
        spriteOverride: sprite,
      });
    }
  }
}

export interface ProjectedDeathUnit {
  readonly id: string;
  readonly owner: string;
  readonly type: UnitType;
  readonly position: HexCoord;
  readonly faction: string;
}

export interface UnitDeathSnapshot {
  readonly unit: ProjectedDeathUnit;
  readonly viewerId: string;
  readonly expiresAtMs: number;
}

function hasDeathVisual(unit: { readonly owner: string; readonly type: UnitType }): boolean {
  return isPirateOwner(unit.owner) || hasPngDeathClip(unit.type);
}

/**
 * Records viewer-scoped combat death snapshots from M3.3 `ViewerCombatPresentation`
 * or projected visible `MapRenderView.units` without ever looking up removed raw units (#2470, #2472).
 */
export function recordCombatDeathSnapshots(
  snapshots: Map<string, UnitDeathSnapshot>,
  view: Pick<MapRenderView, 'viewerId' | 'units' | 'factionLookup'> | null,
  result: { readonly attackerId: string; readonly defenderId: string; readonly attackerSurvived: boolean; readonly defenderSurvived: boolean },
  presentation: RenderCombatPresentation | undefined,
  timestampMs: number,
): void {
  const factionLookup = view?.factionLookup ?? {};
  if (presentation) {
    for (const [unitId, survived, participant] of [
      [result.attackerId, result.attackerSurvived, presentation.attacker],
      [result.defenderId, result.defenderSurvived, presentation.defender],
    ] as const) {
      if (
        !survived
        && participant.visible
        && participant.ownerId !== null
        && participant.type !== null
        && participant.position !== null
        && hasDeathVisual({ owner: participant.ownerId, type: participant.type })
      ) {
        snapshots.set(unitId, {
          unit: {
            id: unitId,
            owner: participant.ownerId,
            type: participant.type,
            position: { ...participant.position },
            faction: getFactionFromLookup(factionLookup, participant.ownerId),
          },
          viewerId: presentation.viewerId,
          expiresAtMs: timestampMs + DEATH_STATE_MS,
        });
      }
    }
    return;
  }
  if (!view) return;
  for (const [unitId, survived] of [
    [result.attackerId, result.attackerSurvived],
    [result.defenderId, result.defenderSurvived],
  ] as const) {
    const unit = view.units[unitId];
    if (survived || !unit) continue;
    if (hasDeathVisual(unit)) {
      snapshots.set(unitId, {
        unit: {
          id: unit.id,
          owner: unit.owner,
          type: unit.type,
          position: { ...unit.position },
          faction: unit.faction,
        },
        viewerId: view.viewerId,
        expiresAtMs: timestampMs + DEATH_STATE_MS,
      });
    }
  }
}

export function buildUnitDeathEntities(
  snapshots: ReadonlyMap<string, UnitDeathSnapshot>,
  viewerId: string,
  timestampMs: number,
): SpriteEntity[] {
  const entities: SpriteEntity[] = [];
  for (const [unitId, snapshot] of snapshots) {
    if (snapshot.expiresAtMs <= timestampMs || snapshot.viewerId !== viewerId) continue;
    entities.push({
      id: unitId,
      memberIds: [unitId],
      kind: 'unit',
      subtype: snapshot.unit.type,
      coord: snapshot.unit.position,
      state: 'death',
      stateEpoch: snapshot.expiresAtMs - DEATH_STATE_MS,
      faction: snapshot.unit.faction,
      damage: 3,
      stackCount: 1,
      selected: false,
      health: 0,
      fortified: false,
      roleMarker: 'chevron',
      anchorOffsetFactor: { x: 0, y: 0 },
      civId: snapshot.unit.owner,
    });
  }
  return entities;
}

export function positionMovingPirateHeadquarters(
  entities: readonly PirateHeadquartersMapEntity[],
  animations: TimedMovementAnimation[],
  currentTimeMs: number,
): PirateHeadquartersMapEntity[] {
  return entities.map(entity => {
    if (entity.subtype !== 'deep-sea-flotilla' || entity.mode !== 'current' || !entity.flagshipUnitId) {
      return entity;
    }
    const animation = animations.find(candidate => candidate.unit.id === entity.flagshipUnitId);
    if (!animation) return entity;
    const progress = animation.duration <= 0
      ? 1
      : clamp((currentTimeMs - animation.startTime) / animation.duration, 0, 1);
    return {
      ...entity,
      coord: getMovementAnimationPosition(animation, progress).coord,
      behaviorMode: 'relocating',
    };
  });
}
