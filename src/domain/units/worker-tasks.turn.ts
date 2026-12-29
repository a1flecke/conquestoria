import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import type { WorkingState } from '@/core/working-state';
import { hexKey } from '@/kernel/hex-utils';

export function clearCompletedWorkerTasksForImprovement(
  state: GameState,
  coord: HexCoord,
): GameState {
  const key = hexKey(coord);
  const tile = state.map.tiles[key];
  if (!tile || tile.improvementTurnsLeft > 0) return state;

  let changed = false;
  const nextUnits: WorkingState['units'] = {};
  for (const [unitId, unit] of Object.entries(state.units)) {
    if (
      unit.workerTask
      && hexKey(unit.workerTask.coord) === key
      && unit.workerTask.action === tile.improvement
    ) {
      nextUnits[unitId] = { ...unit, workerTask: undefined };
      changed = true;
    } else {
      nextUnits[unitId] = unit;
    }
  }

  return changed ? { ...state, units: nextUnits } : state;
}

export function clearCompletedWorkerTasksForRoad(
  state: GameState,
  coord: HexCoord,
): GameState {
  const key = hexKey(coord);
  const tile = state.map.tiles[key];
  if (!tile || (tile.roadTurnsLeft ?? 0) > 0) return state;

  let changed = false;
  const nextUnits: WorkingState['units'] = {};
  for (const [unitId, unit] of Object.entries(state.units)) {
    if (
      unit.workerTask
      && unit.workerTask.action === 'build_road'
      && hexKey(unit.workerTask.coord) === key
    ) {
      nextUnits[unitId] = { ...unit, workerTask: undefined };
      changed = true;
    } else {
      nextUnits[unitId] = unit;
    }
  }

  return changed ? { ...state, units: nextUnits } : state;
}
