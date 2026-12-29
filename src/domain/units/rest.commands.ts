import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import { withUnit } from '@/domain/civs';
import { entryOf } from '@/kernel/record-entry';
import { restUnit } from './healing.commands';
import { getRestActionAvailability } from './rest.queries';

/** Revalidate the selection against the active seat before exposing a supply reason. */
export function applyRestOrder(state: GameState, id: string):
  | { ok: false; state: GameState; reason?: string }
  | { ok: true; state: GameState; unit: Unit } {
  const unit = entryOf(state.units, id);
  if (!unit || unit.owner !== state.currentPlayer || state.civilizations[unit.owner]?.isEliminated) {
    return { ok: false, state };
  }
  const rest = getRestActionAvailability(unit);
  if (!rest.available) return { ok: false, state, reason: rest.reason };
  const resting = restUnit(unit);
  return { ok: true, state: withUnit(state, resting), unit: resting };
}
