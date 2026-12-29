import type { GameState } from '@/core/types';
import type { LegendaryWonderAvailabilityStatus, LegendaryWonderProject } from './wonder.types';
import {
  getLegendaryWonderDefinition,
  getLegendaryWonderDefinitions,
  type LegendaryWonderDefinition,
} from '@/domain/production';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import { compareCanonicalKey } from '@/kernel/canonical-serialization';
import { scrapLegendaryWonderConstruction } from './construction.commands';
import {
  evaluateLegendaryWonderEligibility,
  getLegendaryWonderEligibility,
  memoizeAvailableResources,
} from './eligibility.queries';
import {
  getEffectiveLegendaryWonderInvestment,
  getLegendaryWonderAvailabilityKey,
  indexFirstProjectEntries,
  projectTripleKey,
} from './project-table.queries';
import { syncLegendaryWonderQuestSteps } from './quest-progress.queries';

export function reconcileLegendaryWonderAvailability(state: GameState): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  let nextState = state;
  const orderedProjects = Object.entries(state.legendaryWonderProjects ?? {})
    .sort(([leftKey], [rightKey]) => compareCanonicalKey(leftKey, rightKey));
  for (const [projectId, rawProject] of orderedProjects) {
    if (rawProject.phase !== 'building') continue;
    const definition = getLegendaryWonderDefinition(rawProject.wonderId);
    if (!definition) continue;
    const project = syncLegendaryWonderQuestSteps(nextState, rawProject);
    nextState = {
      ...nextState,
      legendaryWonderProjects: { ...nextState.legendaryWonderProjects, [projectId]: project },
    };
    const completedBy = nextState.completedLegendaryWonders?.[project.wonderId];
    if (getEffectiveLegendaryWonderInvestment(nextState, project) >= definition.productionCost) {
      continue;
    }
    if (completedBy && completedBy.ownerId !== project.ownerId) {
      events.push({ type: 'wonder:legendary-lost', data: {
        civId: project.ownerId,
        cityId: project.cityId,
        wonderId: project.wonderId,
        goldRefund: Math.floor(getEffectiveLegendaryWonderInvestment(nextState, project) / 2),
        transferableProduction: 0,
      } });
      nextState = scrapLegendaryWonderConstruction(nextState, projectId, 'rival-completed');
      continue;
    }
    const eligibility = getLegendaryWonderEligibility(nextState, project.ownerId, project.cityId, definition);
    if (eligibility.blockers.some(blocker => blocker.kind === 'resource')) {
      events.push({ type: 'wonder:legendary-lost', data: {
        civId: project.ownerId,
        cityId: project.cityId,
        wonderId: project.wonderId,
        goldRefund: Math.floor(getEffectiveLegendaryWonderInvestment(nextState, project) / 2),
        transferableProduction: 0,
      } });
      nextState = scrapLegendaryWonderConstruction(nextState, projectId, 'required-resource-lost');
    } else if (definition.questSteps.some(step => step.type === 'resource-count')
      && project.questSteps.some(step => !step.completed)) {
      events.push({ type: 'wonder:legendary-lost', data: {
        civId: project.ownerId,
        cityId: project.cityId,
        wonderId: project.wonderId,
        goldRefund: Math.floor(getEffectiveLegendaryWonderInvestment(nextState, project) / 2),
        transferableProduction: 0,
      } });
      nextState = scrapLegendaryWonderConstruction(nextState, projectId, 'resource-count-quest-lost');
    }
  }
  const previousAvailability = nextState.legendaryWonderAvailability ?? {};
  const availability = { ...previousAvailability };
  // #1934: nextState does not change below, so each lookup is built once: the first project per (owner, wonder) and
  // per (owner, city, wonder) in iteration order, and each civ's resource access.
  const projects = nextState.legendaryWonderProjects ?? {};
  const firstProjectByOwnerWonder = new Map<string, LegendaryWonderProject>();
  const orderedNextProjects = Object.entries(projects)
    .sort(([leftKey], [rightKey]) => compareCanonicalKey(leftKey, rightKey));
  for (const [, candidate] of orderedNextProjects) {
    const ownerWonder = `${candidate.ownerId}\u0000${candidate.wonderId}`;
    if (!firstProjectByOwnerWonder.has(ownerWonder)) firstProjectByOwnerWonder.set(ownerWonder, candidate);
  }
  const firstProjectKeyByTriple = indexFirstProjectEntries(projects);
  const availableResourcesFor = memoizeAvailableResources(nextState);
  const isBuildable = (civId: string, cityId: string, definition: LegendaryWonderDefinition): boolean =>
    evaluateLegendaryWonderEligibility(nextState, civId, cityId, definition, {
      project: () => {
        const key = firstProjectKeyByTriple.get(projectTripleKey(civId, cityId, definition.id));
        return key === undefined ? undefined : projects[key];
      },
      availableResources: () => availableResourcesFor(civId),
    }).buildable;
  for (const civ of Object.values(nextState.civilizations)) {
    for (const definition of getLegendaryWonderDefinitions()) {
      let project: LegendaryWonderProject | undefined;
      for (const cityId of civ.cities) {
        const key = firstProjectKeyByTriple.get(projectTripleKey(civ.id, cityId, definition.id));
        if (key !== undefined) {
          project = projects[key];
          break;
        }
      }
      project ??= firstProjectByOwnerWonder.get(`${civ.id}\u0000${definition.id}`);
      const completion = nextState.completedLegendaryWonders?.[definition.id];
      let status: LegendaryWonderAvailabilityStatus;
      if (completion) status = completion.ownerId === civ.id ? 'completed' : 'lost_race';
      else if (project?.phase === 'building') status = 'building';
      else if (project?.phase === 'questing') status = 'questing';
      else if (project?.phase === 'lost_race') status = 'lost_race';
      else {
        const cityId = civ.cities.find(cityId => isBuildable(civ.id, cityId, definition));
        status = cityId ? 'buildable' : 'blocked';
      }
      const key = getLegendaryWonderAvailabilityKey(civ.id, definition.id);
      const previous = previousAvailability[key]?.status;
      availability[key] = { status };
      if (civ.isHuman && previous !== status && (previous !== undefined || status === 'buildable')) {
        const cityActions = status === 'buildable'
          ? civ.cities
            .filter(cityId => isBuildable(civ.id, cityId, definition))
            .slice(0, 2)
            .map(cityId => ({
              cityId,
              wonderId: definition.id,
              label: `Build in ${nextState.cities[cityId]?.name ?? 'city'}`,
            }))
          : [];
        events.push({ type: 'wonder:legendary-availability', data: {
          recipientCivId: civ.id,
          wonderId: definition.id,
          status,
          cityActions,
        } });
      }
    }
  }
  return { state: { ...nextState, legendaryWonderAvailability: availability }, events };
}
