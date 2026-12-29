import type { City } from '@/domain/cities';
import type { GameState } from '@/core/types';
import type { LegendaryWonderProject } from './wonder.types';
import { readLegendaryWonderDefinition } from '@/domain/production';
import { getActiveResourceSourceCount } from '@/domain/resources';
import { mapDistance } from '@/kernel/hex-utils';
import { describeLegendaryWonderStep } from './quest-step-text.queries';
import { getResearchCountProgress } from './research-count.queries';
import { routeMatchesLegendaryWonderRequirement } from './wonder-city-requirements.queries';
import { countLegendaryWonderDiscoverySites, getLegendaryWonderMilitaryQuestProgress } from './wonder-history.queries';

function evaluateLegendaryWonderStep(state: GameState, project: LegendaryWonderProject, stepId: string): boolean {
  const definition = readLegendaryWonderDefinition(project.wonderId);
  const step = definition?.questSteps.find(candidate => candidate.id === stepId);
  const city = state.cities[project.cityId];
  const civ = state.civilizations[project.ownerId];
  if (!definition || !step || !city || !civ) {
    return false;
  }
  if (step.type === 'resource-count') {
    return getActiveResourceSourceCount(state, project.ownerId, step.resource, {
      scope: step.scope,
      cityId: step.scope === 'host-city' ? project.cityId : undefined,
    }) >= step.target;
  }
  if (step.type === 'required-techs') {
    return step.techIds.every(techId => civ.techState.completed.includes(techId));
  }
  if (step.type === 'specific-buildings') {
    if (step.cityScope === 'host-city') return step.buildingIds.every(id => city.buildings.includes(id));
    return civ.cities.filter(cityId =>
      step.buildingIds.every(id => state.cities[cityId]?.buildings.includes(id)),
    ).length >= (step.targetCount ?? 1);
  }
  if (step.type === 'network-plan-resolutions') {
    return (state.legendaryWonderHistory?.networkPlanResolutions ?? []).filter(record =>
      record.civId === project.ownerId && step.definitionIds.includes(record.definitionId)
      && (!step.stableOnly || record.stable)
      && (!step.hostCityOnly || record.cityId === project.cityId),
    ).length >= step.targetCount;
  }
  if (
    step.type === 'field-combat-roles'
    || step.type === 'surviving-combat-wins'
    || step.type === 'fort-completions'
    || step.type === 'fortification-repels'
    || step.type === 'successful-interceptions'
  ) {
    const progress = getLegendaryWonderMilitaryQuestProgress(state, project.ownerId, step);
    return progress.current >= progress.target
      && (progress.secondaryCurrent === undefined || progress.secondaryCurrent >= (progress.secondaryTarget ?? 0));
  }

  switch (step.type) {
    case 'discover_wonder':
      return Object.values(state.wonderDiscoverers)
        .filter(discoverers => discoverers.includes(project.ownerId))
        .length >= (step.targetCount ?? 1);
    case 'trade_route':
    case 'trade-routes-established':
      return (state.marketplace?.tradeRoutes ?? [])
        .filter(route => route.fromCityId === project.cityId || civ.cities.includes(route.fromCityId))
        .filter(route => routeMatchesLegendaryWonderRequirement(
        state, route, step.routeRequirement ?? 'any', step.minimumRouteDistance ?? 0,
      )).length >= (step.targetCount ?? 1);
    case 'research_count': {
      const progress = getResearchCountProgress(project, step, civ);
      return progress.current >= progress.target;
    }
    case 'defeat_stronghold': {
      const matchingStrongholds = (state.legendaryWonderHistory?.destroyedStrongholds ?? [])
        .filter(record => {
          if (record.civId !== project.ownerId) return false;
          if (step.scope === 'near-city') {
            return mapDistance(state.map, record.position, city.position) <= (step.radius ?? 4);
          }
          return true;
        });
      return matchingStrongholds.length >= (step.targetCount ?? 1);
    }
    case 'buildings-in-multiple-cities': {
      const minimumBuildings = step.minimumBuildingsPerCity ?? 3;
      const hostQualifies = city.buildings.length >= minimumBuildings;
      if (step.cityScope === 'host-city' && !hostQualifies) {
        return false;
      }
      return civ.cities.map(cityRef => state.cities[cityRef])
        .filter((candidate): candidate is City => Boolean(candidate))
        .filter(candidate => candidate.buildings.length >= minimumBuildings).length >= (step.targetCount ?? 2);
    }
    case 'map-discoveries':
      return countLegendaryWonderDiscoverySites(
        state,
        project.ownerId,
        step.discoveryTypes ?? ['natural-wonder'],
      ) >= (step.targetCount ?? 2);
  }
}

export function syncLegendaryWonderQuestSteps(state: GameState, project: LegendaryWonderProject): LegendaryWonderProject {
  const definition = readLegendaryWonderDefinition(project.wonderId);
  return {
    ...project,
    questSteps: project.questSteps.map(step => {
      const definitionStep = definition?.questSteps.find(candidate => candidate.id === step.id);
      // #1934: a completed step stays completed (except a resource count), and evaluating has no effect, so a
      // completed step is not evaluated again.
      const completed = definitionStep?.type === 'resource-count'
        ? evaluateLegendaryWonderStep(state, project, step.id)
        : step.completed || evaluateLegendaryWonderStep(state, project, step.id);
      return {
        ...step,
        description: completed
          ? (definitionStep?.description ?? step.description)
          : describeLegendaryWonderStep(state, project, definitionStep, step.description),
        completed,
      };
    }),
  };
}
