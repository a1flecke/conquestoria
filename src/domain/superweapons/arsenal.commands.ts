import type { GameState } from '@/core/types';
import { withMajorCiv } from '@/domain/civs';
import { getStrategicArsenal } from './arsenal.queries';

/**
 * Completion side-effect for the `warhead` production item (turn-manager.ts calls
 * this when result.completedBuilding === 'warhead', mirroring the existing
 * sacred_council/circular_manufacturing_network completion-hook precedent at that
 * same call site). Immutable per .claude/rules/game-systems.md; a no-op for an
 * unknown civ id rather than throwing, matching this file's other defensive reads.
 */
export function addWarheadToArsenal(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return state;
  return withMajorCiv(state, civId, current => ({ ...current, strategicArsenal: getStrategicArsenal(current) + 1 }));
}

/**
 * Spend one warhead on a successful strategic strike (#545 MR3, strategic-strike-system.ts
 * calls this only after getStrategicLaunchLegality confirms strategicArsenal >= 1).
 * Floors at 0 defensively -- callers are expected to have already checked legality,
 * but this must never go negative, matching getStrategicArsenal's "absent means zero"
 * convention. Immutable, no-op for an unknown civ, same shape as addWarheadToArsenal.
 */
export function spendStrategicArsenal(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return state;
  return withMajorCiv(state, civId, current => ({ ...current, strategicArsenal: Math.max(0, getStrategicArsenal(current) - 1) }));
}
