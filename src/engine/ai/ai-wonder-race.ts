import { requireIndex } from '@/kernel/record-entry';
import { compareCanonicalKey } from '@/kernel/canonical-serialization';
import { getCapitalCityId, getOwnedCityCount, resolveCivDefinition, withMajorCiv } from '@/domain/civs';
import { calculateProjectedCityYields, getAvailableBuildings, getReservedNationalProjectKeys } from '@/domain/cities';
import { getLegendaryWonderDefinition } from '@/domain/production';
import { dispatchEngineEmpireAction } from '@/engine/commands';
import {
  getEffectiveLegendaryWonderInvestment,
  getEligibleLegendaryWonders,
  getLegendaryWonderTacticalEffectAiValue,
  loseLegendaryWonderRace,
} from '@/domain/wonders';
import { getCivAvailableResources } from '@/domain/resources';
import { resolveCivilizationEra } from '@/domain/research';
import { personalitySafe } from './ai-pirate-response';
import { hasStationedSpyIntel } from './ai-spy-decisions';
import { chooseProduction } from './ai-strategy';
import { ownCiv, type AITurn, type GameState, type PersonalityTraits } from './ai-turn-agenda';

interface AbandonLegendaryWonderRaceResult {
  state: GameState;
  lostEvents: Array<{
    civId: string;
    cityId: string;
    wonderId: string;
    goldRefund: number;
    transferableProduction: number;
  }>;
}

export function abandonLostLegendaryWonderRace(state: GameState, civId: string): AbandonLegendaryWonderRaceResult {
  if (!state.legendaryWonderProjects) {
    return { state, lostEvents: [] };
  }

  let nextState = state;
  const lostEvents: AbandonLegendaryWonderRaceResult['lostEvents'] = [];
  // #1274: hoist the canonical owned-city count once per civ instead of
  // scanning `state.cities` for every project in the loop below.
  const ownedCityCount = getOwnedCityCount(state, civId);

  for (const projectKey of Object.keys(state.legendaryWonderProjects).sort(compareCanonicalKey)) {
    const project = nextState.legendaryWonderProjects?.[projectKey];
    if (!project) {
      continue;
    }
    if (project.ownerId !== civId || project.phase !== 'building') {
      continue;
    }

    const rivalProjects = Object.entries(nextState.legendaryWonderProjects ?? {}).filter(([, rivalProject]) =>
      rivalProject.wonderId === project.wonderId
      && rivalProject.ownerId !== civId
      && rivalProject.phase === 'building'
      && hasStationedSpyIntel(nextState, civId, rivalProject.ownerId, rivalProject.cityId),
    );

    const rivalLeader = rivalProjects
      .map(([key, rivalProject]) => ({
        key,
        project: rivalProject,
        investedProduction: getEffectiveLegendaryWonderInvestment(nextState, rivalProject),
      }))
      .sort((left, right) =>
        (Number.isFinite(right.investedProduction) ? right.investedProduction : -Infinity)
        - (Number.isFinite(left.investedProduction) ? left.investedProduction : -Infinity)
        || left.key.localeCompare(right.key))[0];
    const projectInvestment = getEffectiveLegendaryWonderInvestment(nextState, project);
    if (!rivalLeader || rivalLeader.investedProduction < projectInvestment + 100) {
      continue;
    }

    const city = nextState.cities[project.cityId];
    const currentQueue = city?.productionQueue ?? [];
    const compensation = loseLegendaryWonderRace(projectInvestment);
    const fallbackBuild = city ? chooseLegendaryWonderFallback(nextState, civId, city.id, personalitySafe(nextState, civId), ownedCityCount) : 'warrior';
    const currentProjects = nextState.legendaryWonderProjects ?? {};

    nextState = {
      ...withMajorCiv(nextState, civId, current => ({
        ...current,
        gold: (Number.isFinite(current.gold) ? current.gold : 0) + (Number.isFinite(compensation.goldRefund) ? Math.max(0, compensation.goldRefund) : 0),
      })),
      cities: city ? {
        ...nextState.cities,
        [city.id]: {
          ...city,
          productionQueue: [fallbackBuild, ...currentQueue.filter(item => item !== `legendary:${project.wonderId}`)],
          productionProgress: compensation.transferableProduction,
        },
      } : nextState.cities,
      legendaryWonderProjects: {
        ...currentProjects,
        [projectKey]: {
          ...project,
          phase: 'lost_race',
          investedProduction: projectInvestment,
          transferableProduction: compensation.transferableProduction,
        },
      },
    };

    lostEvents.push({
      civId,
      cityId: project.cityId,
      wonderId: project.wonderId,
      goldRefund: compensation.goldRefund,
      transferableProduction: compensation.transferableProduction,
    });
  }

  return { state: nextState, lostEvents };
}

function chooseLegendaryWonderFallback(
  state: GameState,
  civId: string,
  cityId: string,
  personality: PersonalityTraits,
  ownedCityCount: number,
): string {
  const civilization = state.civilizations[civId];
  const city = state.cities[cityId];
  if (!civilization || !city) {
    return 'warrior';
  }

  const civDef = resolveCivDefinition(state, civilization.civType);
  const yields = calculateProjectedCityYields(state, cityId, civDef?.bonusEffect);
  const civResources = getCivAvailableResources(state, civId);
  const builtNPKeys = getReservedNationalProjectKeys(state, civId);
  const availableBuildings = getAvailableBuildings(
    city,
    civilization.techState.completed,
    state.map,
    civResources,
    resolveCivilizationEra(civilization.techState.completed),
    builtNPKeys,
    civId,
    undefined,
    getCapitalCityId(state, civId),
  ).map(building => building.id);
  const atWar = civilization.diplomacy.atWarWith.length > 0;

  // walls now grant ×1.25 city defense (combat-system getCityDefenseBreakdown), gated on legality (#1901)
  if (availableBuildings.includes('walls')) {
    return 'walls';
  }

  if (yields.food <= city.population) {
    const foodChoice = ['granary', 'herbalist', 'aqueduct'].find(buildingId =>
      availableBuildings.includes(buildingId),
    );
    if (foodChoice) {
      return foodChoice;
    }
  }

  if (yields.production < 3) {
    const productionChoice = ['workshop', 'lumbermill', 'quarry-building', 'forge'].find(buildingId =>
      availableBuildings.includes(buildingId),
    );
    if (productionChoice) {
      return productionChoice;
    }
  }

  if (atWar) {
    const militaryChoice = ['barracks', 'stable', 'armory', 'war-academy'].find(buildingId =>
      availableBuildings.includes(buildingId),
    );
    if (militaryChoice) {
      return militaryChoice;
    }
  }

  if (availableBuildings.length > 0) {
    return chooseProduction(personality, availableBuildings, atWar, ownedCityCount);
  }

  return 'warrior';
}

function scoreLegendaryWonderOpportunity(state: GameState, civId: string, cityId: string, wonderId: string): number {
  const definition = getLegendaryWonderDefinition(wonderId);
  const city = state.cities[cityId];
  const civ = state.civilizations[civId];
  if (!definition || !city || !civ) {
    return Number.NEGATIVE_INFINITY;
  }

  const costPenalty = Math.floor(definition.productionCost / 40);
  const cityBonus = definition.cityRequirement === 'river'
    ? 25
    : definition.cityRequirement === 'coastal'
      ? 20
      : 10;
  const rewardBonus = (definition.reward.civYieldBonus?.science ?? 0) * 8
    + (definition.reward.civYieldBonus?.production ?? 0) * 8
    + (definition.reward.civYieldBonus?.gold ?? 0) * 6
    + (definition.reward.cityYieldBonus?.production ?? 0) * 6
    + (definition.reward.cityYieldBonus?.food ?? 0) * 5;
  const tacticalRewardBonus = getLegendaryWonderTacticalEffectAiValue(definition.reward.tacticalEffects);
  const techMomentum = civ.techState.completed.length;

  return 100 + cityBonus + rewardBonus + tacticalRewardBonus + techMomentum - costPenalty;
}

/** Starts the best wonder a city with an empty queue may build, two at a time in the whole empire. */
export function startReadyWonders(state: GameState, { civId, bus }: AITurn): GameState {
  let next = state;
  for (const cityId of ownCiv(next, civId).cities) {
    const city = next.cities[cityId];
    if (!city || city.productionQueue.length > 0) continue;
    const activeWonderBuilds = Object.values(next.cities).filter(candidate =>
      candidate.owner === civId && candidate.productionQueue[0]?.startsWith('legendary:'),
    ).length;
    if (activeWonderBuilds >= 2) continue;

    // #1934: only a wonder with a ready-to-build project here can be started, and the eligibility check (which
    // seeds a copy of the whole project table) changes no state, so a city with none skips it.
    const readyWonderIds = new Set<string>();
    for (const project of Object.values(next.legendaryWonderProjects ?? {})) {
      if (project.ownerId === civId && project.cityId === cityId && project.phase === 'ready_to_build') {
        readyWonderIds.add(project.wonderId);
      }
    }
    if (readyWonderIds.size === 0) continue;

    const wonderCandidates = getEligibleLegendaryWonders(next, civId, cityId)
      .filter(wonderId => readyWonderIds.has(wonderId))
      .sort((left, right) =>
        scoreLegendaryWonderOpportunity(next, civId, cityId, right)
        - scoreLegendaryWonderOpportunity(next, civId, cityId, left),
      );

    if (wonderCandidates.length > 0) {
      const started = dispatchEngineEmpireAction(next, {
        actor: { kind: next.civilizations[civId]?.isHuman ? 'automation' : 'ai', civId },
        action: { kind: 'start-legendary-wonder', cityId, wonderId: requireIndex(wonderCandidates, 0) },
        bus,
      });
      if (started.ok) next = started.state;
    }
  }
  return next;
}
