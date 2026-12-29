import type { GameState } from '@/core/types';
import type { LegendaryWonderProject } from './wonder.types';
import type { ResourceType } from '@/core/types/resources';
import type { LegendaryWonderDefinition } from '@/domain/production';
import { getCivAvailableResources } from '@/domain/resources';
import { findLegendaryWonderProjectEntry, isLegendaryWonderStillAvailable } from './project-table.queries';
import { hasCityRequirement } from './wonder-city-requirements.queries';

export type LegendaryWonderBlocker =
  | { kind: 'quest-incomplete'; incompleteStepIds: string[] }
  | { kind: 'required-tech'; techId: string }
  | { kind: 'resource'; resource: ResourceType }
  | { kind: 'city-requirement'; requirement: 'coastal' | 'river' }
  | { kind: 'lost-race' };

export interface LegendaryWonderEligibility {
  buildable: boolean;
  blockers: LegendaryWonderBlocker[];
}

export function getLegendaryWonderEligibility(
  state: GameState,
  civId: string,
  cityId: string,
  definition: LegendaryWonderDefinition,
): LegendaryWonderEligibility {
  return evaluateLegendaryWonderEligibility(state, civId, cityId, definition, {
    project: () => findLegendaryWonderProjectEntry(state, civId, cityId, definition.id)?.[1],
    availableResources: () => getCivAvailableResources(state, civId),
  });
}

/**
 * #1934: what an eligibility check reads that a caller looping over many wonders or cities can compute once.
 * Both must answer exactly what `findLegendaryWonderProjectEntry` and `getCivAvailableResources` answer on the
 * state being checked.
 */
interface LegendaryWonderEligibilityInputs {
  project: () => LegendaryWonderProject | undefined;
  availableResources: () => Set<ResourceType>;
}

/** Per-civ memo of `getCivAvailableResources` for one unchanging state. */
export function memoizeAvailableResources(state: GameState): (civId: string) => Set<ResourceType> {
  const byCiv = new Map<string, Set<ResourceType>>();
  return civId => {
    let resources = byCiv.get(civId);
    if (!resources) {
      resources = getCivAvailableResources(state, civId);
      byCiv.set(civId, resources);
    }
    return resources;
  };
}

export function evaluateLegendaryWonderEligibility(
  state: GameState,
  civId: string,
  cityId: string,
  definition: LegendaryWonderDefinition,
  inputs: LegendaryWonderEligibilityInputs,
): LegendaryWonderEligibility {
  const civ = state.civilizations[civId];
  const city = state.cities[cityId];
  if (!civ || !city || city.owner !== civId) {
    return { buildable: false, blockers: [{ kind: 'city-requirement', requirement: definition.cityRequirement === 'any' ? 'river' : definition.cityRequirement }] };
  }

  const blockers: LegendaryWonderBlocker[] = [];
  const project = inputs.project();
  const incompleteStepIds = project?.questSteps.filter(step => !step.completed).map(step => step.id) ?? [];
  if (incompleteStepIds.length > 0) blockers.push({ kind: 'quest-incomplete', incompleteStepIds });
  for (const techId of definition.requiredTechs) {
    if (!civ.techState.completed.includes(techId)) blockers.push({ kind: 'required-tech', techId });
  }
  const availableResources = inputs.availableResources();
  for (const resource of definition.requiredResources as ResourceType[]) {
    if (!availableResources.has(resource)) blockers.push({ kind: 'resource', resource });
  }
  if (definition.cityRequirement !== 'any' && !hasCityRequirement(state, cityId, definition.cityRequirement)) {
    blockers.push({ kind: 'city-requirement', requirement: definition.cityRequirement });
  }
  if (!isLegendaryWonderStillAvailable(state, definition.id)) blockers.push({ kind: 'lost-race' });

  return { buildable: blockers.length === 0, blockers };
}
