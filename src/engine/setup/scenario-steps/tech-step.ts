import type { GameState } from '@/core/types';
import { getTechById } from '@/systems/tech-system';
import { ScenarioError, type TechStep } from '@/engine/setup/scenario-types';
import { withMajorCiv } from '@/systems/civilization-liveness';

export function applyTechStep(state: GameState, step: TechStep): GameState {
  const civ = state.civilizations[step.civId];
  if (!civ) throw new ScenarioError(`Unknown civId "${step.civId}" in tech step`);

  for (const techId of step.techIds) {
    if (!getTechById(techId)) throw new ScenarioError(`Unknown tech id "${techId}" in tech step`);
  }

  return withMajorCiv(state, step.civId, current => ({
    ...current,
    techState: {
      ...current.techState,
      completed: [...new Set([...current.techState.completed, ...step.techIds])],
    },
  }));
}
