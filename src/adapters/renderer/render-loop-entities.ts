import { getVisibility, projectUnitForPlayer, type ViewerCombatPresentation } from '@/domain/visibility';
import { isPirateOwner } from '@/kernel/owner-kind';
import { hasPngDeathClip } from './sprites/png/png-sprite-catalog';
import { DEATH_STATE_MS, type PirateSpriteStateController } from './pirate-sprite-state';
import { getMovementAnimationPosition, type UnitMovementAnimation } from './unit-movement-animation';
import { resolveUnitVisual } from './unit-visual-resolver';
import type { SpriteEntity } from './sprite-overlay';
import {
  buildUnitMapPresentations,
  getDamage,
  getFaction,
  type GameState,
  type Unit,
  type VisibilityMap,
} from './unit-map-presentation';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import type { PirateHeadquartersMapEntity } from './pirate-headquarters-presentation';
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
 * Not a pure function: mutates `pirateSpriteState` as a side effect (clears expired combat/pirate
 * transients on read, inside PirateSpriteStateController.resolve()). Calling this twice with the
 * same arguments in the same frame can return different results for the second call — call it
 * exactly once per frame, matching the real render loop's usage.
 */
export function buildUnitEntities(
  state: GameState,
  viewerId: string,
  viewerVisibility: VisibilityMap,
  movingUnitIds: ReadonlySet<string>,
  selectedUnitId: string | null = null,
  pirateSpriteState: PirateSpriteStateController,
  nowMs: number,
): SpriteEntity[] {
  return buildUnitMapPresentations(
    state,
    viewerId,
    viewerVisibility,
    movingUnitIds,
    selectedUnitId,
  ).map(presentation => {
    const faction = state.pirates?.factions[presentation.leadUnit.owner];
    // besieging shares blockading's sprite mode/tier (#522) -- the apex threat must
    // never render as indistinguishable from a harmless patrol.
    const persistentMode = faction?.behavior === 'besieging' || faction?.behavior === 'blockading'
      ? 'blockade' as const
      : faction?.behavior === 'raiding' ? 'raid' as const : 'patrol' as const;
    const visual = faction
      ? pirateSpriteState.resolve(presentation.leadUnitId, {
          mode: persistentMode,
          damage: presentation.damage as 0 | 1 | 2 | 3,
          tier: faction.behavior === 'besieging' || faction.behavior === 'blockading' ? 3 : faction.behavior === 'raiding' ? 2 : 1,
          stage: faction.maritimeStage,
        }, nowMs)
      : null;
    // Non-pirate units have no PirateSpriteVisualState (mode/tier/stage are pirate-only
    // concepts), but applyCombatVisual() records an attack/hurt/death transient for every
    // combat's attacker/defender unconditionally, pirate or not — this reads it back for
    // everyone else so the transient doesn't just expire unread.
    const combatState = visual?.state
      ?? pirateSpriteState.resolveTransientState(presentation.leadUnitId, nowMs);
    // A unit mid-way through a multi-turn improvement build shows a sustained "work" pose
    // (matching cq-work-bob/.cq-tool's infinite loop) whenever nothing more urgent (an
    // active combat transient) is already claiming its state -- combat always wins.
    const entityState = combatState === 'idle' && presentation.leadUnit.workerTask ? 'work' as const : combatState;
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

function movingUnitDamage(unit: Unit): 0 | 1 | 2 | 3 {
  if ((UNIT_DEFINITIONS[unit.type].strength) === 0 || unit.health >= 76) return 0;
  if (unit.health >= 51) return 1;
  if (unit.health >= 26) return 2;
  return 3;
}

export function buildMovingUnitEntities(
  state: GameState,
  animations: TimedMovementAnimation[],
  currentTimeMs: number,
  colorLookup: Record<string, string>,
  viewerVisibility: VisibilityMap,
): SpriteEntity[] {
  return animations.flatMap(animation => {
    if (getVisibility(viewerVisibility, animation.to) !== 'visible') return [];
    const authoritativeUnit = state.units[animation.unit.id];
    if (!animation.detachedFromState && (!authoritativeUnit || authoritativeUnit.owner !== animation.unit.owner)) {
      return [];
    }
    const progress = animation.duration <= 0
      ? 1
      : clamp((currentTimeMs - animation.startTime) / animation.duration, 0, 1);
    const frame = getMovementAnimationPosition(animation, progress);
    const unit = authoritativeUnit ?? animation.unit;
    const visual = resolveUnitVisual(state, unit, colorLookup, frame.motion);
    return [{
      id: unit.id,
      memberIds: [unit.id],
      kind: 'unit' as const,
      subtype: unit.type,
      coord: frame.coord,
      state: 'walk' as const,
      faction: getFaction(state, unit.owner),
      damage: movingUnitDamage(unit),
      stackCount: 1,
      health: unit.health,
      fortified: unit.isFortified,
      roleMarker: visual.roleMarker,
      civId: unit.owner,
    }];
  });
}

export function drawUnitMovementAnimations(
  ctx: CanvasRenderingContext2D, state: GameState, camera: Camera, animations: readonly TimedMovementAnimation[],
  now: number, colorLookup: Record<string, string>, viewerVisibility: VisibilityMap,
  overlayActiveIds: ReadonlySet<string>,
): void {
  for (const animation of animations) {
    if (getVisibility(viewerVisibility, animation.to) === 'unexplored') continue;
    const elapsed = now - animation.startTime;
    const progress = animation.duration <= 0
      ? 1
      : Math.min(1, Math.max(0, elapsed / animation.duration));
    const frame = getMovementAnimationPosition(animation, progress);
    const visual = resolveUnitVisual(state, animation.unit, colorLookup, frame.motion);
    const useSprites = camera.zoom >= LOD_SPRITE_ZOOM_THRESHOLD;
    const sprite = useSprites
      ? spriteCache.getUnitMotion(animation.unit.type, visual.spriteOwnerId, frame.motion, getDamage(animation.unit))
      : null;
    if (overlayActiveIds.has(animation.unit.id)) continue;
    for (const { x, y } of getHexViewportCopies(state.map, camera, frame.coord)) {
      drawUnitGlyph(ctx, state, animation.unit, x, y, camera.hexSize * camera.zoom, colorLookup, {
        stackSize: 1,
        stackIndex: 0,
        motion: frame.motion,
        useSprites,
        spriteOverride: sprite,
      });
    }
  }
}

export interface UnitDeathSnapshot {
  readonly unit: Unit;
  readonly viewerId: string;
  readonly expiresAtMs: number;
}

function hasDeathVisual(unit: Unit): boolean {
  return isPirateOwner(unit.owner) || hasPngDeathClip(unit.type);
}

/** Records viewer-scoped combat death snapshots without reading fog for already-authorized presentations (#2470). */
export function recordCombatDeathSnapshots(
  snapshots: Map<string, UnitDeathSnapshot>,
  state: GameState | null,
  result: { readonly attackerId: string; readonly defenderId: string; readonly attackerSurvived: boolean; readonly defenderSurvived: boolean },
  presentation: ViewerCombatPresentation | undefined,
  timestampMs: number,
): void {
  if (presentation) {
    for (const [unitId, survived, participant] of [
      [result.attackerId, result.attackerSurvived, presentation.attacker],
      [result.defenderId, result.defenderSurvived, presentation.defender],
    ] as const) {
      if (!survived && participant.visible && participant.unit && hasDeathVisual(participant.unit)) {
        snapshots.set(unitId, {
          unit: { ...participant.unit },
          viewerId: presentation.viewerId,
          expiresAtMs: timestampMs + DEATH_STATE_MS,
        });
      }
    }
    return;
  }
  if (!state) return;
  const viewerId = state.currentPlayer;
  const visibility = state.civilizations[viewerId]?.visibility;
  for (const [unitId, survived] of [
    [result.attackerId, result.attackerSurvived],
    [result.defenderId, result.defenderSurvived],
  ] as const) {
    const unit = state.units[unitId];
    if (survived || !unit) continue;
    const projected = unit.owner === viewerId
      ? unit
      : (visibility && getVisibility(visibility, unit.position) === 'visible'
        ? projectUnitForPlayer({ ...unit, health: Math.max(1, unit.health) }, state, viewerId)
        : null);
    if (projected && hasDeathVisual(projected)) {
      snapshots.set(unitId, {
        unit: { ...projected, health: 0 },
        viewerId,
        expiresAtMs: timestampMs + DEATH_STATE_MS,
      });
    }
  }
}

export function buildUnitDeathEntities(
  state: GameState,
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
      faction: getFaction(state, snapshot.unit.owner),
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
  state: GameState,
  entities: PirateHeadquartersMapEntity[],
  animations: TimedMovementAnimation[],
  currentTimeMs: number,
): PirateHeadquartersMapEntity[] {
  return entities.map(entity => {
    if (entity.subtype !== 'deep-sea-flotilla' || entity.mode !== 'current') return entity;
    const headquarters = state.pirates?.factions[entity.factionId]?.headquarters;
    if (!headquarters || headquarters.kind !== 'deep-sea-flotilla') return entity;
    const animation = animations.find(candidate => candidate.unit.id === headquarters.flagshipUnitId);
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
