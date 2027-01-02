import { requireMajorCiv, withMajorCiv } from '@/domain/civs';
/**
 * Folds a ScenarioDefinition into a GameState by starting from the canonical
 * createNewGame/createHotSeatGame constructor, then applying each step
 * through the same system helpers gameplay uses. See
 * docs/superpowers/specs/2026-08-16-issue-846-scenario-infrastructure-design.md.
 */
import type { GameState, Unit } from '@/core/types';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { hexKey } from '@/kernel/hex-utils';
import { refreshLastSeenPresentationsForCiv, updateVisibility, withCivilizationContactsFromVisibility } from '@/domain/visibility';
import { ScenarioError, type ScenarioDefinition, type ScenarioStep } from '@/engine/setup/scenario-types';
import { applyUnitStep } from '@/engine/setup/scenario-steps/unit-step';
import { applyCityStep } from '@/engine/setup/scenario-steps/city-step';
import { applyCampStep } from '@/engine/setup/scenario-steps/camp-step';
import { applyTechStep } from '@/engine/setup/scenario-steps/tech-step';
import { applyDiplomacyStep } from '@/engine/setup/scenario-steps/diplomacy-step';
import { applyGoldStep } from '@/engine/setup/scenario-steps/gold-step';
import { applyTerrainRegion, clearStartingUnits, validateAuthoredStep } from '@/engine/setup/scenario-steps/authored-start';

function applyTerrainStep(state: GameState, step: Extract<ScenarioStep, { kind: 'terrain' }>): GameState {
  const key = hexKey(step.position);
  const tile = state.map.tiles[key];
  if (!tile) throw new ScenarioError(`Invalid coordinate ${key} in terrain step`);
  return { ...state, map: { ...state.map, tiles: { ...state.map.tiles, [key]: { ...tile, terrain: step.terrain } } } };
}

export function applyCoreScenarioStep(state: GameState, step: ScenarioStep): GameState {
  switch (step.kind) {
    case 'clear-starting-units': return clearStartingUnits(state);
    case 'terrain-region': return applyTerrainRegion(state, step);
    case 'terrain': return applyTerrainStep(state, step);
    case 'unit': return applyUnitStep(state, step);
    case 'city': return applyCityStep(state, step);
    case 'camp': return applyCampStep(state, step);
    case 'tech': return applyTechStep(state, step);
    case 'diplomacy': return applyDiplomacyStep(state, step);
    case 'gold': return applyGoldStep(state, step);
  }
}

function refreshVisibilityAndContacts(state: GameState): GameState {
  for (const civId of Object.keys(state.civilizations)) {
    const civ = requireMajorCiv(state.civilizations, civId, 'refreshVisibilityAndContacts');
    const civUnits = civ.units
      .map(unitId => state.units[unitId])
      .filter((unit): unit is Unit => unit != null);
    const cityPositions = Object.values(state.cities)
      .filter(city => city.owner === civId)
      .map(city => city.position);
    const { visibility } = updateVisibility(civ.visibility, civUnits, state.map, cityPositions);
    state = withMajorCiv(state, civId, current => ({ ...current, visibility }));
  }
  for (const civId of Object.keys(state.civilizations)) {
    const refreshed = refreshLastSeenPresentationsForCiv(state, civId);
    state = withMajorCiv(state, civId, () => requireMajorCiv(refreshed.civilizations, civId, 'refreshVisibilityAndContacts'));
    state = withCivilizationContactsFromVisibility(state, civId).state;
  }
  return state;
}

export function buildScenarioWithStepRunner<TStep extends { readonly kind: string }>(
  definition: ScenarioDefinition<TStep>,
  runStep: (state: GameState, step: TStep) => GameState,
): GameState {
  let state: GameState = definition.base.kind === 'solo'
    ? createNewGame({ ...definition.base.config, seed: definition.seed })
    : createHotSeatGame(definition.base.config, definition.seed);

  const authored = definition.steps[0]?.kind === 'clear-starting-units';
  definition.steps.forEach((step, index) => {
    try {
      if (step.kind === 'clear-starting-units' && index !== 0) {
        throw new ScenarioError('clear-starting-units must be the first scenario step');
      }
      const next = runStep(state, step);
      if (authored) validateAuthoredStep(state, next);
      state = next;
    } catch (error) {
      if (!authored && error instanceof ScenarioError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      const stepNumber = authored ? index + 1 : index;
      throw new ScenarioError(`Scenario "${definition.name}" step ${stepNumber} (${step.kind}) failed: ${reason}`);
    }
  });

  return refreshVisibilityAndContacts(state);
}

export function buildScenario(definition: ScenarioDefinition): GameState {
  return buildScenarioWithStepRunner(definition, applyCoreScenarioStep);
}
