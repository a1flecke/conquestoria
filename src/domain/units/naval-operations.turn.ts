import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { WorkingState } from '@/core/working-state';
import { getFreeStandingOwnedUnits } from '@/domain/civs';
import {
  NAVAL_ACTION_COST,
  NAVAL_MAX_AWAY_TURNS,
  NAVAL_NEAR_PORT_RECOVERY,
  readAwayTurns,
  unitParticipatesInNavalOperations,
} from './naval-endurance.queries';
import { getNavalPorts, getNavalSupportSource } from './naval-operations.queries';

/**
 * End-of-round progression for one civ's fleet. Immutable (returns the same state object when
 * nothing changed). Mirrors the placement of `resolveLandSupplyForCiv` in `turn-manager.ts`; reads
 * `hasActed` before the owner's next `resetUnitTurn`, exactly like land supply's attack proxy.
 */
export function resolveNavalOperationsForCiv(state: GameState, civId: string): GameState {
  if (state.civilizations[civId]?.isEliminated) return state;
  const ports = getNavalPorts(state, civId);
  let units: WorkingState['units'] | null = null;

  for (const unit of getFreeStandingOwnedUnits(state, civId)) {
    if (!unitParticipatesInNavalOperations(unit)) continue;
    const current = readAwayTurns(unit);
    const support = getNavalSupportSource(state, civId, unit.position, ports);
    const acted = unit.hasActed === true && unit.isResting !== true;

    let next: number;
    if (support?.kind === 'in-port') next = 0;
    else if (support) next = acted ? current : Math.max(0, current - NAVAL_NEAR_PORT_RECOVERY);
    else next = Math.min(NAVAL_MAX_AWAY_TURNS, current + 1 + (acted ? NAVAL_ACTION_COST : 0));

    const unchanged = next === current && (next > 0 ? unit.navalOps?.awayTurns === next : unit.navalOps === undefined);
    if (unchanged) continue;

    units ??= { ...state.units };
    if (next === 0) {
      const { navalOps: _cleared, ...rest } = unit;
      units[unit.id] = rest as Unit;
    } else {
      units[unit.id] = { ...unit, navalOps: { awayTurns: next } };
    }
  }

  return units ? { ...state, units } : state;
}
