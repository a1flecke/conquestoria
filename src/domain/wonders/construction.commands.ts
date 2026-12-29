import type { GameState } from '@/core/types';
import type { LegendaryWonderProject } from './wonder.types';
import { withCity, withMajorCiv } from '@/domain/civs';
import {
  beginCityMaterialOccurrence,
  getLegendaryWonderDefinition,
  syncCityMaterialCommitment,
} from '@/domain/production';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import { getEligibleLegendaryWonders } from './buildable-wonders.rules';
import { initializeLegendaryWonderProjectsForCity } from './project-seeding.commands';
import {
  findLegendaryWonderProjectEntry,
  getEffectiveLegendaryWonderInvestment,
  getLegendaryWonderAvailabilityKey,
  hasActiveLegendaryWonderBuildForCiv,
  isLegendaryWonderStillAvailable,
} from './project-table.queries';
import {
  createHostLocationLegendaryWonderIntelEntry,
  createStartedLegendaryWonderIntelEntry,
  recordLegendaryWonderIntel,
} from './wonder-intel.commands';

export function unlockLegendaryWonderProject(
  state: GameState,
  civId: string,
  wonderId: string,
): LegendaryWonderProject {
  const projectEntry = Object.entries(state.legendaryWonderProjects ?? {}).find(([, project]) =>
    project.ownerId === civId && project.wonderId === wonderId,
  );
  const project = projectEntry?.[1];
  if (!project) {
    throw new Error(`Legendary wonder project ${wonderId} not found`);
  }

  return {
    ...project,
    phase: project.questSteps.every(step => step.completed) ? 'ready_to_build' : project.phase,
  };
}

export function loseLegendaryWonderRace(investedProduction: number): {
  goldRefund: number;
  transferableProduction: number;
  lostProduction: number;
} {
  const goldRefund = Math.floor(investedProduction * 0.25);
  const transferableProduction = Math.floor(investedProduction * 0.25);
  const lostProduction = investedProduction - goldRefund - transferableProduction;

  return {
    goldRefund,
    transferableProduction,
    lostProduction,
  };
}

export type LegendaryWonderScrapReason = 'required-resource-lost' | 'resource-count-quest-lost' | 'rival-completed';

export function scrapLegendaryWonderConstruction(
  state: GameState,
  projectId: string,
  reason: LegendaryWonderScrapReason,
): GameState {
  const project = state.legendaryWonderProjects?.[projectId];
  const city = project && state.cities[project.cityId];
  if (!project || !city) return state;
  const queueItem = `legendary:${project.wonderId}`;
  const active = city.productionQueue[0] === queueItem;
  const investedProduction = getEffectiveLegendaryWonderInvestment(state, project);
  const safeInvested = Number.isFinite(investedProduction) ? Math.max(0, investedProduction) : 0;
  const refundGold = Math.floor(safeInvested / 2);
  const phase = reason === 'rival-completed'
    ? 'lost_race'
    : reason === 'resource-count-quest-lost' ? 'questing' : 'ready_to_build';
  const result: GameState = {
    ...withMajorCiv(withCity(state, {
        ...city,
        productionQueue: city.productionQueue.filter(item => item !== queueItem),
        productionProgress: active ? 0 : city.productionProgress,
      }), project.ownerId, current => ({
      ...current,
      gold: (Number.isFinite(current.gold) ? current.gold : 0) + refundGold,
    })),
    legendaryWonderProjects: {
      ...state.legendaryWonderProjects,
      [projectId]: { ...project, phase, investedProduction: 0, transferableProduction: 0 },
    },
  };
  // #1506 MR09: only an active wonder head changes the occurrence; a tail removal keeps it.
  return active
    ? beginCityMaterialOccurrence(result, city.id)
    : syncCityMaterialCommitment(result, city.id);
}

export function startLegendaryWonderBuild(
  state: GameState,
  civId: string,
  cityId: string,
  wonderId: string,
): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  const seededState = initializeLegendaryWonderProjectsForCity(state, civId, cityId);
  const projectEntry = findLegendaryWonderProjectEntry(seededState, civId, cityId, wonderId);
  const projectKey = projectEntry?.[0];
  const project = projectEntry?.[1];
  if (
    !projectKey
    || !project
    || project.phase !== 'ready_to_build'
    || !isLegendaryWonderStillAvailable(seededState, wonderId)
    || !getEligibleLegendaryWonders(seededState, civId, cityId).includes(wonderId)
    || hasActiveLegendaryWonderBuildForCiv(seededState, civId, wonderId, cityId)
  ) {
    return { state: seededState, events };
  }

  const wonderDefinition = getLegendaryWonderDefinition(project.wonderId);
  const city = seededState.cities[cityId];
  const civilization = seededState.civilizations[civId];
  const pendingEvents = { ...(seededState.pendingEvents ?? {}) };
  let legendaryWonderIntel = { ...(seededState.legendaryWonderIntel ?? {}) };
  const carriedProduction = city?.productionProgress ?? 0;

  for (const [observerId, espionageState] of Object.entries(seededState.espionage ?? {})) {
    if (observerId === civId) {
      continue;
    }

    const hasStationedSpy = Object.values(espionageState.spies).some(spy =>
      spy.status === 'stationed'
      && spy.targetCivId === civId
      && spy.targetCityId === cityId,
    );

    if (!hasStationedSpy) {
      continue;
    }

    const message = `${civilization?.name ?? civId} began ${wonderDefinition?.name ?? project.wonderId} in ${city?.name ?? cityId}.`;
    pendingEvents[observerId] = [
      ...(pendingEvents[observerId] ?? []),
      {
        type: 'legendary-wonder-started',
        message,
        turn: state.turn,
      },
    ];
    legendaryWonderIntel = recordLegendaryWonderIntel(
      {
        ...seededState,
        legendaryWonderIntel,
      },
      observerId,
      createStartedLegendaryWonderIntelEntry({
        projectKey,
        wonderId: project.wonderId,
        civId,
        civName: civilization?.name ?? civId,
        cityId,
        cityName: city?.name ?? cityId,
        revealedTurn: state.turn,
      }),
    );
    if (city) {
      legendaryWonderIntel = recordLegendaryWonderIntel(
        {
          ...seededState,
          legendaryWonderIntel,
        },
        observerId,
        createHostLocationLegendaryWonderIntelEntry({
          projectKey,
          wonderId: project.wonderId,
          civId,
          civName: civilization?.name ?? civId,
          cityId,
          cityName: city.name,
          coord: city.position,
          learnedTurn: state.turn,
          source: 'spy-location',
        }),
      );
    }
    events.push({ type: 'wonder:legendary-race-revealed', data: {
      observerId,
      civId,
      cityId,
      wonderId: project.wonderId,
    } });
  }

  const startedState: GameState = {
    ...seededState,
    pendingEvents,
    legendaryWonderIntel,
    cities: city ? {
        ...seededState.cities,
        [cityId]: {
          ...city,
          productionQueue: [`legendary:${wonderId}`, ...city.productionQueue.filter(item => item !== `legendary:${wonderId}`)],
          productionProgress: carriedProduction,
        },
      } : state.cities,
    legendaryWonderProjects: {
      ...seededState.legendaryWonderProjects,
      [projectKey]: {
        ...project,
        phase: 'building',
        investedProduction: carriedProduction,
        transferableProduction: 0,
      },
    },
  };
  const availabilityKey = getLegendaryWonderAvailabilityKey(civId, wonderId);
  const nextState = {
    ...startedState,
    legendaryWonderAvailability: {
      ...startedState.legendaryWonderAvailability,
      [availabilityKey]: { status: 'building' as const },
    },
  };
  if (civilization?.isHuman) {
    events.push({ type: 'wonder:legendary-availability', data: {
      recipientCivId: civId,
      wonderId,
      status: 'building',
      cityActions: [],
    } });
  }
  // #1506 MR09: the wonder is prepended over the previous head. Release that occurrence's claim
  // immediately (the wonder itself is material-free); the wonder's completion/cancellation restores
  // and funds the next head.
  return { state: beginCityMaterialOccurrence(nextState, cityId), events };
}
