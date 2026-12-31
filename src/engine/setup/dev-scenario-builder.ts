/**
 * Developer-only scenario builder (#2332 S2): delegates all generic canonical
 * steps to the shared production builder (`scenario-builder.ts`) and adds the
 * dev/freight playtest steps (`freight-coast`, `freight-replay`) so they stay
 * out of production bundles.
 */
import { applyCoreScenarioStep, buildScenarioWithStepRunner } from '@/engine/setup/scenario-builder';
import type { ScenarioDefinition, ScenarioState, ScenarioStep } from '@/engine/setup/scenario-types';
import { configureFreightCoast } from '@/engine/setup/scenario-steps/freight-coast';
import { configureFreightReplay } from '@/engine/setup/scenario-steps/freight-replay';
import type { FreightCoast } from '@/engine/setup/scenario-steps/freight-study-sites';

export interface FreightCoastStep {
  readonly kind: 'freight-coast';
  readonly coast: FreightCoast;
}

export interface FreightReplayStep {
  readonly kind: 'freight-replay';
  readonly shortDetour: boolean;
}

export type DevScenarioStep = ScenarioStep | FreightCoastStep | FreightReplayStep;

export type DevScenarioDefinition = ScenarioDefinition<DevScenarioStep>;

function applyDevStep(state: ScenarioState, step: DevScenarioStep): ScenarioState {
  if (step.kind === 'freight-coast') return configureFreightCoast(state, step.coast);
  if (step.kind === 'freight-replay') return configureFreightReplay(state, step.shortDetour);
  return applyCoreScenarioStep(state, step);
}

export function buildDevScenario(definition: DevScenarioDefinition): ScenarioState {
  return buildScenarioWithStepRunner(definition, applyDevStep);
}
