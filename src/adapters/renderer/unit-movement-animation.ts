import { requireIndex } from '@/kernel/record-entry';
import type { HexCoord } from '@/kernel/hex';
import type { RenderMapMeta, RenderMovingUnit } from '@/application/view-models/map-render-view.types';
import type { UnitMotionState } from '@/adapters/renderer/unit-visual-resolver';
import { nearestWrappedCoord } from '@/adapters/renderer/wrap-rendering';
import { getMovementDurationMs } from '@/application/view-models/unit-movement-timing';
import { clamp } from '@/kernel/compare';

export interface UnitMovementAnimation {
  unit: RenderMovingUnit;
  path: HexCoord[];
  renderPath: HexCoord[];
  from: HexCoord;
  to: HexCoord;
  duration: number;
}

export interface UnitMovementFrame {
  coord: HexCoord;
  motion: UnitMotionState;
}

function easeInOut(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

function wrappedRenderStep(from: HexCoord, to: HexCoord, map: Pick<RenderMapMeta, 'width' | 'wrapsHorizontally'>): HexCoord {
  if (!map.wrapsHorizontally) return to;
  return nearestWrappedCoord(from, to, map.width);
}

export function createMovementAnimation(
  unit: RenderMovingUnit,
  path: HexCoord[],
  map: Pick<RenderMapMeta, 'width' | 'wrapsHorizontally'>,
): UnitMovementAnimation {
  if (path.length < 2) {
    const coord = path[0] ?? unit.position;
    return { unit, path: [coord], renderPath: [coord], from: coord, to: coord, duration: 0 };
  }
  const renderPath: HexCoord[] = [requireIndex(path, 0)];
  for (let i = 1; i < path.length; i++) {
    renderPath.push(wrappedRenderStep(requireIndex(renderPath, i - 1), requireIndex(path, i), map));
  }
  const steps = path.length - 1;
  return {
    unit,
    path,
    renderPath,
    from: requireIndex(path, 0),
    to: requireIndex(path, path.length - 1),
    duration: getMovementDurationMs(steps),
  };
}

export function getMovementAnimationPosition(animation: UnitMovementAnimation, progress: number): UnitMovementFrame {
  if (animation.renderPath.length < 2) {
    return { coord: animation.renderPath[0] ?? animation.from, motion: 'idle' };
  }

  const clamped = clamp(progress, 0, 1);
  const steps = animation.renderPath.length - 1;
  const rawStepProgress = clamped * steps;
  const stepIndex = Math.min(steps - 1, Math.floor(rawStepProgress));
  const stepFraction = rawStepProgress - stepIndex;
  const segEased = easeInOut(stepFraction);

  const segFrom = requireIndex(animation.renderPath, stepIndex);
  const segTo = requireIndex(animation.renderPath, stepIndex + 1);

  return {
    coord: {
      q: segFrom.q + (segTo.q - segFrom.q) * segEased,
      r: segFrom.r + (segTo.r - segFrom.r) * segEased,
    },
    motion: Math.floor(rawStepProgress * 6) % 2 === 0 ? 'move-a' : 'move-b',
  };
}

export function getMovingUnitIds(animations: UnitMovementAnimation[]): Set<string> {
  return new Set(animations.map(animation => animation.unit.id));
}
