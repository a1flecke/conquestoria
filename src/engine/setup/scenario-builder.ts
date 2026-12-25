import { requireIndex } from '@/systems/record-entry';
import { withMajorCiv } from '@/systems/civilization-liveness';
/**
 * Folds a ScenarioDefinition into a GameState by starting from the canonical
 * createNewGame/createHotSeatGame constructor, then applying each step
 * through the same system helpers gameplay uses. See
 * docs/superpowers/specs/2026-08-16-issue-846-scenario-infrastructure-design.md.
 */
import type { GameState, Unit } from '@/core/types';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { hexKey } from '@/kernel/hex-utils';
import { updateVisibility } from '@/systems/fog-of-war';
import { refreshLastSeenPresentationsForCiv } from '@/systems/last-seen-presentation';
import { withCivilizationContactsFromVisibility } from '@/systems/discovery-system';
import { ScenarioError, type ScenarioDefinition, type ScenarioStep } from '@/engine/setup/scenario-types';
import { applyUnitStep } from '@/engine/setup/scenario-steps/unit-step';
import { applyCityStep } from '@/engine/setup/scenario-steps/city-step';
import { applyCampStep } from '@/engine/setup/scenario-steps/camp-step';
import { applyTechStep } from '@/engine/setup/scenario-steps/tech-step';
import { applyDiplomacyStep } from '@/engine/setup/scenario-steps/diplomacy-step';
import { applyGoldStep } from '@/engine/setup/scenario-steps/gold-step';
import { configureFreightReplay } from '@/engine/setup/scenario-steps/freight-replay';
import { configureFreightCoast } from '@/engine/setup/scenario-steps/freight-coast';

function applyTerrainStep(state: GameState, step: Extract<ScenarioStep, { kind: 'terrain' }>): GameState {
  const key = hexKey(step.position);
  const tile = state.map.tiles[key];
  if (!tile) throw new ScenarioError(`Invalid coordinate ${key} in terrain step`);
  return { ...state, map: { ...state.map, tiles: { ...state.map.tiles, [key]: { ...tile, terrain: step.terrain } } } };
}

function applyStep(state: GameState, step: ScenarioStep): GameState {
  switch (step.kind) {
    case 'terrain': return applyTerrainStep(state, step);
    case 'unit': return applyUnitStep(state, step);
    case 'city': return applyCityStep(state, step);
    case 'camp': return applyCampStep(state, step);
    case 'tech': return applyTechStep(state, step);
    case 'diplomacy': return applyDiplomacyStep(state, step);
    case 'gold': return applyGoldStep(state, step);
    case 'freight-coast': return configureFreightCoast(state, step.coast);
    case 'freight-replay': return configureFreightReplay(state, step.shortDetour);
  }
}

function refreshVisibilityAndContacts(state: GameState): GameState {
  for (const civId of Object.keys(state.civilizations)) {
    const civ = requireIndex(state.civilizations, civId);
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
    state = {
      ...state,
      civilizations: { ...state.civilizations, [civId]: requireIndex(refreshed.civilizations, civId) },
    };
    state = withCivilizationContactsFromVisibility(state, civId).state;
  }
  return state;
}

export function buildScenario(definition: ScenarioDefinition): GameState {
  let state: GameState = definition.base.kind === 'solo'
    ? createNewGame({ ...definition.base.config, seed: definition.seed })
    : createHotSeatGame(definition.base.config, definition.seed);

  definition.steps.forEach((step, index) => {
    try {
      state = applyStep(state, step);
    } catch (error) {
      if (error instanceof ScenarioError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new ScenarioError(`Scenario "${definition.name}" step ${index} (${step.kind}) failed: ${reason}`);
    }
  });

  return refreshVisibilityAndContacts(state);
}
