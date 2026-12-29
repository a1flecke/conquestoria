import type { GameState } from '@/core/types';
import type { LegendaryWonderProject } from './wonder.types';
import type { WorkingState } from '@/core/working-state';
import { applyResearchCompletionConsequences } from '@/domain/cities';
import { getMajorCiv, resolveCivDefinition } from '@/domain/civs';
import { beginCityMaterialOccurrence, getLegendaryWonderDefinition } from '@/domain/production';
import { applyResearchBonus } from '@/domain/research';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import { compareCanonicalKey } from '@/kernel/canonical-serialization';
import { initializeLegendaryWonderProjectsForAllCities } from './project-seeding.commands';
import {
  getEffectiveLegendaryWonderInvestment,
  isLegendaryWonderStillAvailable,
  sanitizeLegendaryWonderProjects,
} from './project-table.queries';
import { syncLegendaryWonderQuestSteps } from './quest-progress.queries';
import { recordKnownHumanLegendaryWonderCompletionIntel } from './wonder-intel.commands';
import { sanitizeLegendaryWonderIntel } from './wonder-intel.queries';

export function tickLegendaryWonderProjects(state: GameState): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  const seededState = initializeLegendaryWonderProjectsForAllCities({
    ...state,
    legendaryWonderProjects: sanitizeLegendaryWonderProjects(state),
  });
  if (!seededState.legendaryWonderProjects) {
    return { state: seededState, events };
  }

  const updatedProjects: Record<string, LegendaryWonderProject> = {};
  const updatedCities = { ...seededState.cities };
  const materialTransitionCityIds = new Set<string>();
  // #1934: the tick replaces the record of each civilization it pays, instead of deep-copying them all every round.
  const updatedCivilizations: WorkingState['civilizations'] = { ...seededState.civilizations };
  const completedLegendaryWonders = { ...(seededState.completedLegendaryWonders ?? {}) };
  let legendaryWonderIntel = sanitizeLegendaryWonderIntel(seededState);
  const completedResearches: Array<{ civId: string; techId: string }> = [];
  let changed = seededState !== state;

  const orderedProjectEntries = Object.entries(seededState.legendaryWonderProjects)
    .sort(([leftKey], [rightKey]) => compareCanonicalKey(leftKey, rightKey));

  for (const [projectId, rawProject] of orderedProjectEntries) {
    if (updatedProjects[projectId]) {
      continue;
    }

    const project = syncLegendaryWonderQuestSteps(seededState, rawProject);
    const city = updatedCities[project.cityId];
    const definition = getLegendaryWonderDefinition(project.wonderId);

    if (project.phase === 'questing' && project.questSteps.every(step => step.completed)) {
      events.push({ type: 'wonder:legendary-ready', data: {
        civId: project.ownerId,
        cityId: project.cityId,
        wonderId: project.wonderId,
      } });
      updatedProjects[projectId] = {
        ...project,
        phase: 'ready_to_build',
      };
      changed = true;
      continue;
    }

    if (project.phase === 'building' && city?.productionQueue[0] === `legendary:${project.wonderId}`) {
      const investedProduction = city.productionProgress;
      if (definition && investedProduction >= definition.productionCost) {
        if (!isLegendaryWonderStillAvailable(seededState, project.wonderId)) {
          updatedProjects[projectId] = project;
          changed = true;
          continue;
        }

        const completedTech = applyLegendaryWonderReward(state, updatedCivilizations, project.ownerId, definition.reward);
        if (completedTech) {
          events.push({ type: 'tech:completed', data: { civId: project.ownerId, techId: completedTech } });
          completedResearches.push({ civId: project.ownerId, techId: completedTech });
        }
        events.push({ type: 'wonder:legendary-completed', data: {
          civId: project.ownerId,
          cityId: project.cityId,
          wonderId: project.wonderId,
          turnCompleted: state.turn,
        } });
        updatedProjects[projectId] = {
          ...project,
          phase: 'completed',
          investedProduction: definition.productionCost,
          transferableProduction: 0,
        };
        completedLegendaryWonders[project.wonderId] = {
          ownerId: project.ownerId,
          cityId: project.cityId,
          turnCompleted: state.turn,
        };
        legendaryWonderIntel = recordKnownHumanLegendaryWonderCompletionIntel(
          {
            ...seededState,
            civilizations: updatedCivilizations,
            cities: updatedCities,
            completedLegendaryWonders,
            legendaryWonderIntel,
          },
          {
            wonderId: project.wonderId,
            civId: project.ownerId,
            completionTurn: state.turn,
            learnedTurn: state.turn,
          },
        );
        updatedCities[city.id] = {
          ...city,
          productionQueue: city.productionQueue.slice(1),
          productionProgress: 0,
        };
        materialTransitionCityIds.add(city.id);

        for (const [rivalProjectId, rivalRawProject] of orderedProjectEntries) {
          const rivalProject = syncLegendaryWonderQuestSteps(seededState, rivalRawProject);
          if (rivalProjectId === projectId || rivalProject.wonderId !== project.wonderId || rivalProject.phase === 'completed') {
            continue;
          }

          const rivalInvestment = getEffectiveLegendaryWonderInvestment(seededState, rivalProject);
          const goldRefund = Math.floor(rivalInvestment / 2);
          const rivalCity = updatedCities[rivalProject.cityId];

          updatedProjects[rivalProjectId] = {
            ...rivalProject,
            phase: 'lost_race',
            investedProduction: 0,
            transferableProduction: 0,
          };

          const rival = getMajorCiv(updatedCivilizations, rivalProject.ownerId);
          if (rival) {
            updatedCivilizations[rivalProject.ownerId] = {
              ...rival,
              gold: (Number.isFinite(rival.gold) ? rival.gold : 0) + goldRefund,
            };
          }

          if (rivalCity) {
            const wasActivelyBuilding = rivalCity.productionQueue[0] === `legendary:${rivalProject.wonderId}`;
            updatedCities[rivalCity.id] = {
              ...rivalCity,
              productionQueue: rivalCity.productionQueue.filter(item => item !== `legendary:${rivalProject.wonderId}`),
              productionProgress: wasActivelyBuilding ? 0 : rivalCity.productionProgress,
            };
            // #1506 MR09: every stood-down rival city (not only the first) releases its active
            // occurrence and attempts the restored head.
            if (wasActivelyBuilding) materialTransitionCityIds.add(rivalCity.id);
          }

          if (rivalInvestment > 0) {
            events.push({ type: 'wonder:legendary-lost', data: {
              civId: rivalProject.ownerId,
              cityId: rivalProject.cityId,
              wonderId: rivalProject.wonderId,
              goldRefund,
              transferableProduction: 0,
            } });
          }
        }
      } else {
        updatedProjects[projectId] = {
          ...project,
          investedProduction,
        };
      }
      changed = true;
      continue;
    }

    if (project.phase === 'building' && city) {
      updatedProjects[projectId] = {
        ...project,
        investedProduction: city.productionProgress,
      };
      changed = true;
      continue;
    }

    updatedProjects[projectId] = project;
  }

  if (!changed) {
    return { state, events };
  }

  let nextState: GameState = {
    ...seededState,
    cities: updatedCities,
    civilizations: updatedCivilizations,
    legendaryWonderProjects: updatedProjects,
    completedLegendaryWonders,
    legendaryWonderIntel,
  };
  for (const completion of completedResearches) {
    const settled = applyResearchCompletionConsequences(nextState, completion.civId, completion.techId);
    nextState = settled.state;
    events.push(...settled.events);
  }
  for (const cityId of materialTransitionCityIds) {
    nextState = beginCityMaterialOccurrence(nextState, cityId);
  }
  return { state: nextState, events };
}

/** Pays a completed wonder's owner in `civilizations`, the tick's working copy; returns the tech it finished, if any. */
function applyLegendaryWonderReward(
  state: GameState,
  civilizations: WorkingState['civilizations'],
  ownerId: string,
  reward: NonNullable<ReturnType<typeof getLegendaryWonderDefinition>>['reward'],
): string | null {
  const civilization = getMajorCiv(civilizations, ownerId);
  if (!civilization) {
    return null;
  }

  const civBonus = resolveCivDefinition(state, civilization.civType)?.bonusEffect;
  const wonderRewardMultiplier = civBonus?.type === 'wonder_rewards' ? civBonus.rewardMultiplier : 1;

  if (reward.instantResearch) {
    const amount = Math.round(reward.instantResearch * wonderRewardMultiplier);
    if (!civilization.techState.currentResearch) {
      // Same fallback as a natural-wonder discovery: with no active project the instant
      // research has nothing to speed up, so it pays its weight in gold instead of
      // banking progress no system can ever spend.
      civilizations[ownerId] = {
        ...civilization,
        gold: (Number.isFinite(civilization.gold) ? civilization.gold : 0) + amount,
      };
      return null;
    }
    const result = applyResearchBonus(civilization.techState, amount);
    civilizations[ownerId] = { ...civilization, techState: result.state };
    return result.completedTech;
  }

  return null;
}
