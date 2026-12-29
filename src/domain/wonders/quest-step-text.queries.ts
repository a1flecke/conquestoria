import type { GameState } from '@/core/types';
import type { LegendaryWonderProject } from './wonder.types';
import { getLegendaryWonderDefinition } from '@/domain/production';
import { getResearchCountProgress, type ResearchCountStep } from './research-count.queries';
import { getLegendaryWonderMilitaryQuestProgress } from './wonder-history.queries';

export function getDefaultQuestStepDescription(step: NonNullable<ReturnType<typeof getLegendaryWonderDefinition>>['questSteps'][number]): string {
  switch (step.type) {
    case 'required-techs':
      return `Research ${step.techIds.length} required technologies.`;
    case 'specific-buildings':
      return step.cityScope === 'host-city'
        ? 'Complete the required buildings in this city.'
        : 'Complete the required building in separate cities.';
    case 'network-plan-resolutions':
      return `Resolve ${step.targetCount} Stable network plans.`;
    case 'discover_wonder':
      return 'Discover a natural wonder.';
    case 'trade_route':
      return 'Establish a trade route.';
    case 'research_count':
      return `Complete ${step.targetCount ?? 1} technologies${step.track ? ` in ${step.track}` : ''}.`;
    case 'defeat_stronghold':
      return 'Destroy a barbarian stronghold.';
    case 'buildings-in-multiple-cities': {
      const minimumBuildings = step.minimumBuildingsPerCity ?? 3;
      if (step.cityScope === 'host-city' && (step.targetCount ?? 1) === 1) {
        return `Develop this city with at least ${minimumBuildings} completed buildings.`;
      }
      return `Develop ${step.targetCount ?? 2} cities with at least ${minimumBuildings} completed buildings each.`;
    }
    case 'trade-routes-established':
      return `Maintain ${step.targetCount ?? 1} trade routes.`;
    case 'map-discoveries': {
      const discoveryTypes = step.discoveryTypes ?? ['natural-wonder'];
      if (discoveryTypes.length === 1 && discoveryTypes[0] === 'natural-wonder') {
        return `Discover ${step.targetCount ?? 2} natural wonders.`;
      }
      return `Discover ${step.targetCount ?? 2} notable sites across the world.`;
    }
    case 'resource-count':
      return `Secure ${step.target} active ${step.resource} source${step.target === 1 ? '' : 's'}.`;
    case 'field-combat-roles':
      return `Field ${step.targetUnitCount} combat units across ${step.targetRoleCount} roles.`;
    case 'surviving-combat-wins':
      return `Win ${step.targetCount} battles while your unit survives.`;
    case 'fort-completions':
      return `Complete ${step.targetCount} Forts${step.distinctCityTerritories ? ' in distinct city territories' : ''}.`;
    case 'fortification-repels':
      return `Repel ${step.targetCount} attacks from a Fort or Citadel.`;
    case 'successful-interceptions':
      return `Complete ${step.targetCount} successful interceptions.`;
  }
}

export function describeLegendaryWonderStep(
  state: GameState,
  project: LegendaryWonderProject,
  definitionStep: ResearchCountStep | undefined,
  fallback: string,
): string {
  const baseDescription = definitionStep?.description ?? fallback;
  if (!definitionStep) {
    return baseDescription;
  }
  if (
    definitionStep.type === 'field-combat-roles'
    || definitionStep.type === 'surviving-combat-wins'
    || definitionStep.type === 'fort-completions'
    || definitionStep.type === 'fortification-repels'
    || definitionStep.type === 'successful-interceptions'
  ) {
    const progress = getLegendaryWonderMilitaryQuestProgress(state, project.ownerId, definitionStep);
    const secondary = progress.secondaryCurrent === undefined ? '' : `; ${progress.secondaryCurrent}/${progress.secondaryTarget} roles`;
    return `${baseDescription} (${Math.min(progress.current, progress.target)}/${progress.target}${secondary})`;
  }
  if (definitionStep.type !== 'research_count') return baseDescription;
  const civ = state.civilizations[project.ownerId];
  if (!civ) return baseDescription;
  const progress = getResearchCountProgress(project, definitionStep, civ);
  return `${baseDescription} (${Math.min(progress.current, progress.target)}/${progress.target})`;
}
