import type { GameState } from '@/core/types';
import type { LegendaryWonderProject } from './wonder.types';
import type { ResourceType } from '@/core/types/resources';
import { readLegendaryWonderDefinition } from '@/domain/production';
import { getCivAvailableResources } from '@/domain/resources';
import { evaluateLegendaryWonderEligibility } from './eligibility.queries';
import { initializeLegendaryWonderProjectsForCity } from './project-seeding.commands';

export function getEligibleLegendaryWonders(
  state: GameState,
  civId: string,
  cityId: string,
): string[] {
  const seededState = initializeLegendaryWonderProjectsForCity(state, civId, cityId);
  if (!seededState.civilizations[civId] || !seededState.cities[cityId]) {
    return [];
  }

  const projects = seededState.legendaryWonderProjects ?? {};
  let availableResources: Set<ResourceType> | undefined;
  return Object.values(projects)
    .filter(project => project.ownerId === civId && project.cityId === cityId)
    .map(project => project.wonderId)
    .filter(wonderId => {
      const definition = readLegendaryWonderDefinition(wonderId);
      if (!definition) return false;
      return !evaluateLegendaryWonderEligibility(seededState, civId, cityId, definition, {
        // #1934: the project is read only for the quest-incomplete blocker, which this filter ignores, so it is not
        // looked up (that took an index of the whole project table per call).
        project: () => undefined,
        availableResources: () => (availableResources ??= getCivAvailableResources(seededState, civId)),
      }).blockers.some(blocker => blocker.kind !== 'quest-incomplete');
    });
}

export function getReachableLegendaryWonderProjects(
  state: GameState,
  civId: string,
  cityId: string,
): LegendaryWonderProject[] {
  const seededState = initializeLegendaryWonderProjectsForCity(state, civId, cityId);
  const eligibleWonderIds = new Set(getEligibleLegendaryWonders(seededState, civId, cityId));

  return Object.values(seededState.legendaryWonderProjects ?? {}).filter(project =>
    project.ownerId === civId
    && project.cityId === cityId
    && eligibleWonderIds.has(project.wonderId)
    && (project.phase === 'questing' || project.phase === 'ready_to_build'),
  );
}
