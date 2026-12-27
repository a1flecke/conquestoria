import type { GameState } from '@/core/types';
import { ScenarioError, type GoldStep } from '@/engine/setup/scenario-types';
import { withMajorCiv } from '@/systems/civilization-liveness';

export function applyGoldStep(state: GameState, step: GoldStep): GameState {
  const civ = state.civilizations[step.civId];
  if (!civ) throw new ScenarioError(`Unknown civId "${step.civId}" in gold step`);
  return withMajorCiv(state, step.civId, current => ({ ...current, gold: current.gold + step.amount }));
}
