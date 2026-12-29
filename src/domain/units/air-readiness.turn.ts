import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import { getAirBaseSupport, readStrain, unitParticipatesInAirReadiness } from './air-readiness.queries';

/**
 * End-of-round recovery for one civ's air wings. Reads `hasActed` before the owner's next unit
 * reset (same placement as land supply / naval endurance): a round with a mission, rebase or
 * intercept stance gives no recovery. Immutable; returns the same state when nothing changed.
 */
export function resolveAirReadinessForCiv(state: GameState, civId: string): GameState {
  if (state.civilizations[civId]?.isEliminated) return state;
  let units: Record<string, Unit> | null = null;
  for (const unit of Object.values(state.units)) {
    if (unit.owner !== civId || !Number.isFinite(unit.health) || unit.health <= 0 || !unitParticipatesInAirReadiness(unit)) continue;
    const strain = readStrain(unit);
    if (strain === 0 && unit.airStrain === undefined) continue;
    if (unit.hasActed) continue;
    const next = Math.max(0, strain - getAirBaseSupport(state, unit).recoveryPerRound);
    if (next === strain && unit.airStrain === strain) continue;
    units ??= { ...state.units };
    if (next === 0) {
      const { airStrain: _cleared, ...rest } = unit;
      units[unit.id] = rest as Unit;
    } else {
      units[unit.id] = { ...unit, airStrain: next };
    }
  }
  return units ? { ...state, units } : state;
}
