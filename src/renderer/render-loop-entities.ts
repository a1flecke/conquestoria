import { getVisibility } from '@/systems/fog-of-war';
import { getMovementAnimationPosition, type UnitMovementAnimation } from './unit-movement-animation';
import { resolveUnitVisual } from './unit-visual-resolver';
import type { SpriteEntity } from './sprite-overlay';
import {
  buildUnitMapPresentations,
  getFaction,
  type GameState,
  type Unit,
  type VisibilityMap,
} from './unit-map-presentation';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import type { PirateHeadquartersMapEntity } from './pirate-headquarters-presentation';
import type { PirateSpriteStateController } from './pirate-sprite-state';
import { clamp } from '@/kernel/compare';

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
  if ((UNIT_DEFINITIONS[unit.type]?.strength ?? 0) === 0 || unit.health >= 76) return 0;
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
