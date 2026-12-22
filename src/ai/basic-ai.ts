import { requireIndex } from '@/systems/record-entry';
import type {
  GameState,
  Unit,
  PersonalityTraits,
  City,
  UnitType,
} from '@/core/types';
import { EventBus } from '@/core/event-bus';
import { hexKey, mapDistance } from '@/systems/hex-utils';
import { cityFollowsOwnFaith } from '@/systems/city-system';
import { preach, isPreachTargetEligible } from '@/systems/religion-system';
import { foundCityInState } from '@/systems/city-founding-system';
import { canFoundCityAt } from '@/systems/city-territory-system';
import { isFoundingSiteExposed, visibleWarStrikers } from './ai-founding-safety';
import { getOwnedCities, getOwnedCityCount } from '@/systems/city-ownership';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { createUnit } from '@/systems/unit-lifecycle';
import { createOperationalRouting, getKnownOperationalRange, getOperationalRoute } from './ai-operational-routing';
import { applyAutoExploreOrder } from '@/systems/auto-explore-system';
import { chooseNavalReconnaissanceOrder, getIdleExplorerUnitIds, computeAdministrativeExploreLeash } from './ai-exploration';
import { startPathfinderJourneys, startRecoveryJourneys, startSideSettlerJourney, stationHomeGuards } from './ai-standing-journeys';
import { planSideSettlementOrder } from './ai-side-settlement';
import { executeUnitMove, isWorkerBusy } from '@/systems/unit-movement-system';
import {
  getTransportCargo,
  getUnloadDestinations,
  unloadUnitFromTransport,
} from '@/systems/transport-system';
import { resolveCivilizationEra } from '@/systems/tech-definitions';
import { seeTilesWithOtherEyes, updateAndRefreshVisibility } from '@/systems/last-seen-presentation';
import { resolveCivDefinition } from '@/systems/civ-registry';
import { hasDiscoveredMinorCiv, hasMetCivilization, syncCivilizationContactsFromVisibility } from '@/systems/discovery-system';
import { OPPONENT_CHALLENGE_PROFILES, resolveOpponentChallenge } from '@/systems/opponent-challenge';
import { hasManhattanProject } from '@/systems/strategic-arsenal-system';
import { getEligibleStrategicLaunchPlatforms } from '@/systems/strategic-launch-system';
import { executeStrategicLaunch } from '@/systems/strategic-launch-execution-system';
import { evaluateStrategicLaunchDecision } from './ai-strategic-doctrine';

import { chooseProduction } from './ai-strategy';
import { applyAiCityStateWar, buildDiplomacyContexts, applyAiMinorCivGifts, applyAiMinorCivPeace, applyAiMinorCivReparations, applyAiMinorCivQuestPayments, evaluateDiplomacy, evaluateVassalage, evaluateEmbargoResponse, evaluateLeagueResponse } from './ai-diplomacy';
import { NATIONAL_INTENT_POSTURE } from './ai-national-intent-posture';
import { chooseWarGoal } from './ai-war-goals';
import { rememberOvermatchedWar } from './ai-overmatched-war';
import { declareWarGoal, getWarGoalStatus } from '@/systems/war-goal-system';
import { getRivalryProfile } from '@/systems/rivalry-system';
import { proposeSettlement, validateSettlementOffer } from '@/systems/settlement-system';

import { joinEmbargo } from '@/systems/diplomacy-embargoes';
import { inviteToLeague } from '@/systems/diplomacy-leagues';
import { getRelationship } from '@/systems/diplomacy-queries';
import { getPendingPeaceRequestForPair, hasPendingTreatyProposalBetween } from '@/systems/diplomacy-requests';
import { modifyRelationship, recordSpyCaught } from '@/systems/diplomacy-state';
import { applyDiplomaticAction, declareMajorWar, proposeTreatyAgreement, getAvailableActions, resolveDiplomaticAction } from '@/systems/diplomacy-system';
import { getReabsorbQuote } from '@/systems/breakaway-system';
import { chooseTributeDemandTarget } from './ai-tribute';
import { hasArmsControlTreaty } from '@/systems/diplomacy-treaties';
import { getVassalageEligibility, getVassalageMilitaryCount } from '@/systems/diplomacy-vassal-rules';
import { proposeVassalage } from '@/systems/diplomacy-vassalage';
import { resolveOpponentKind } from '@/systems/diplomacy-war';
import { buildDominationKnowledge } from '@/systems/domination-knowledge';
import {
  chooseDominationCounterplayDiplomacyAction,
  isKnownIndependentDominationTarget,
} from './ai-domination';
import {
  embedSpy,
  runCounterIntelSweep,
  attemptInfiltration,
  resolveMissionResult,
  expelSpy,
  executeSpy,
  startInterrogation,
  getMissionStartDenial,
  startDebrief,
  isOperationEffectFullyActive,
  isSpyUnitType,
  getSpyCaptureRelationshipPenalty,
} from '@/systems/espionage-system';
import { getRemoteMissionTargetDenial, startMissionForCiv } from '@/systems/espionage-remote-targets';
import { applyAiGoPublic } from './ai-espionage-grudges';
import { applyOpportunisticWarPenaltyIfCrisisStruck } from '@/systems/crisis-interaction-system';
import { createSimulationRng } from '@/systems/simulation-rng';
import { appeaseFaction } from '@/systems/faction-commands';
import { setFederalismStance, canToggleFederalism, FEDERALISM_TECH_ID } from '@/systems/faction-federalism';
import { getUnrestPressureBreakdown, computeUnrestPressure } from '@/systems/faction-pressure';
import { getEconomyStatusForCiv } from '@/systems/economy-system';
import { createUnrestEvaluationContext, UNREST_TRIGGER_PRESSURE } from '@/systems/faction-unrest-model';
import {
  getProjectedCityLevyUnrestAmount,
  isCityHeldByRecentConquest,
  setCityLevy,
} from '@/systems/city-levy-system';
import { GOVERNANCE_POLICY_DEFINITIONS } from '@/systems/governance-policy-definitions';
import { setGovernancePolicy, isGovernancePolicyActive, getGovernancePolicyEligibility } from '@/systems/governance-policy-system';
import { getGovernanceCapacity, getGovernanceLoad, GOVERNOR_LOAD_COST } from '@/systems/governance-capacity';
import { assignGovernor, canToggleGovernor, GOVERNOR_UNREST_RELIEF, isCityGoverned, moveGovernor } from '@/systems/governor-system';
import {
  getEligibleLegendaryWonders,
  initializeLegendaryWonderProjectsForAllCities,
  loseLegendaryWonderRace,
  startLegendaryWonderBuild,
} from '@/systems/legendary-wonder-system';
import { getAvailableBuildings } from '@/systems/city-system';
import { getReservedNationalProjectKeys } from '@/systems/national-project-system';
import { assignCityFocus, calculateProjectedCityYields } from '@/systems/city-work-system';
import { getLegendaryWonderDefinition } from '@/systems/legendary-wonder-definitions';
import { getLegendaryWonderTacticalEffectAiValue } from '@/systems/legendary-wonder-tactical-effects';
import { BEAST_OWNER } from '@/systems/beast-system';
import { getCivAvailableResources, canEstablishOutpost, performEstablishOutpost } from '@/systems/resource-acquisition-system';
import { establishQuestAwareRoute } from '@/systems/quest-aware-trade-system';
import { emitMinorCivQuestTransitions } from '@/systems/quest-chain-system';
import { getCapitalCity, getCapitalCityId } from '@/systems/capital-system';
import { classifyOwner, isAlwaysHostilePair } from '@/core/owner-kind';
import { buildDiplomaticStrengthEstimates } from '@/systems/diplomatic-strength';
import { processMajorCivStrategicTurnInPlace } from './ai-major-turn';
import { chooseIdleDepletedShipReturn } from './ai-tactics';
import { restWoundedIdleUnits } from './ai-idle-rest';
import { processAIResettlement } from './ai-resettlement';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';
import {
  blocksSpyProcurement,
  prepareMajorCivStrategicPlan,
  type PreparedMajorCivPlan,
} from './ai-prepared-turn';
import { buildKnownPathMap } from './ai-path-knowledge';
import { chooseSaferAnchorage } from './ai-hostility';
import { hasReadyAmphibiousCapture } from './ai-amphibious-routing';
import { hasAICombatRole, hasAITradeRole, NAVAL_RECONNAISSANCE_SOURCE_ID } from '@/systems/unit-strategic-roles';
import { fortifyUnitInState } from '@/systems/unit-lifecycle-system';
import { applyAIFuelConservation, applyAIProduction, refillAIQueuesEmptiedByPurchase, releaseAISpyQueueHeads } from './ai-production';
import { applyAIGoldSpending } from './ai-treasury';
import { applyAIGrandContestDonations } from './ai-grand-contests';
import { applyAIResearch } from './ai-research';
import { getAIProcurementTerms, processAIResourceMarketplace } from './ai-resource-marketplace';
import { applyAIExportPolicies, canAssignAITradeRoute, getAITradeDestination, getAITradeRouteDemand } from './ai-trade-strategy';
import { refreshMarketOffers } from '@/systems/resource-market-offers';
import { setRouteProcurement } from '@/systems/resource-procurement';
import { getCrisisRestoreAssignments } from './ai-crisis-response';
import { applyWorkerAction } from '@/systems/worker-action-system';
import { applyPillageToState, canPillageTile } from '@/systems/pillage-system';
import { isAtWar } from '@/systems/diplomacy-queries';
import { processWorkerDevelopmentInPlace } from './ai-worker-development';
import { chooseAiBoon, chooseBoon } from '@/systems/religion-system';
import { findSpyReturnTile } from '@/systems/unit-spawn-placement';
import { getInfiltrationTargetCity, hasSpyInsideCity } from '@/systems/espionage-infiltration-target';
import { removeUnits } from '@/systems/unit-removal-system';

/** #988: how decisive a military advantage must be before the AI converts a
 * force_vassalage goal into an actual settlement offer -- deliberately much
 * higher than the 0.7 "losing, sue for peace" bar; forcing vassalage is a
 * severe term and should require a rout, not a mere edge. */
const FORCE_VASSALAGE_SETTLEMENT_ADVANTAGE_THRESHOLD = 2.0;

function addAlwaysHostileOwners(
  state: GameState,
  civId: string,
  owners: Set<string>,
  includeBeasts: boolean,
): void {
  for (const unit of Object.values(state.units)) {
    if (!includeBeasts && classifyOwner(unit.owner) === 'beast') continue;
    if (isAlwaysHostilePair(civId, unit.owner)) owners.add(unit.owner);
  }
}

function getPersonality(state: GameState, civType: string): PersonalityTraits {
  const def = resolveCivDefinition(state, civType);
  return def?.personality ?? {
    traits: [],
    warLikelihood: 0.5,
    diplomacyFocus: 0.5,
    expansionDrive: 0.5,
  };
}

import { applyPirateAiResponse, personalitySafe } from './ai-pirate-response';
import {
  chooseAiMission,
  chooseAiSpyTarget,
  emitAiMissionStarted,
  hasStationedSpyIntel,
  rankAiMissions,
  shouldAiRecruitSpy,
  shouldAiStationDefensiveSpy,
} from './ai-spy-decisions';

export {
  applyPirateAiResponse,
  chooseAiMission,
  chooseAiSpyTarget,
  rankAiMissions,
  shouldAiRecruitSpy,
};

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

function getAiLegendaryWonderInvestment(state: GameState, project: NonNullable<GameState['legendaryWonderProjects']>[string]): number {
  const city = state.cities[project.cityId];
  if (project.phase === 'building' && city?.productionQueue[0] === `legendary:${project.wonderId}`) {
    return city.productionProgress;
  }
  return project.investedProduction;
}

function abandonLostLegendaryWonderRace(state: GameState, civId: string): AbandonLegendaryWonderRaceResult {
  if (!state.legendaryWonderProjects) {
    return { state, lostEvents: [] };
  }

  let nextState = state;
  const lostEvents: AbandonLegendaryWonderRaceResult['lostEvents'] = [];
  // #1274: hoist the canonical owned-city count once per civ instead of
  // scanning `state.cities` for every project in the loop below.
  const ownedCityCount = getOwnedCityCount(state, civId);

  for (const [projectKey] of Object.entries(state.legendaryWonderProjects)) {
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
      .map(([, rivalProject]) => ({
        project: rivalProject,
        investedProduction: getAiLegendaryWonderInvestment(nextState, rivalProject),
      }))
      .sort((left, right) => right.investedProduction - left.investedProduction)[0];
    const projectInvestment = getAiLegendaryWonderInvestment(nextState, project);
    if (!rivalLeader || rivalLeader.investedProduction < projectInvestment + 100) {
      continue;
    }

    const city = nextState.cities[project.cityId];
    const currentQueue = city?.productionQueue ?? [];
    const compensation = loseLegendaryWonderRace(projectInvestment);
    const fallbackBuild = city ? chooseLegendaryWonderFallback(nextState, civId, city.id, personalitySafe(nextState, civId), ownedCityCount) : 'warrior';
    const currentProjects = nextState.legendaryWonderProjects ?? {};

    nextState = {
      ...nextState,
      cities: city ? {
        ...nextState.cities,
        [city.id]: {
          ...city,
          productionQueue: [fallbackBuild, ...currentQueue.filter(item => item !== `legendary:${project.wonderId}`)],
          productionProgress: compensation.transferableProduction,
        },
      } : nextState.cities,
      civilizations: {
        ...nextState.civilizations,
        [civId]: {
          ...requireIndex(nextState.civilizations, civId),
          gold: requireIndex(nextState.civilizations, civId).gold + compensation.goldRefund,
        },
      },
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

  const civDef = resolveCivDefinition(state, civilization.civType ?? '');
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

interface ProcessAITurnInternalOptions {
  prepared?: PreparedMajorCivPlan;
  /** The caller owns `state` exclusively and lets this turn change it in place (see `processPreparedAITurnInPlace`). */
  ownsState?: boolean;
}

/**
 * #1693: puts ashore the cargo of a transport that no plan owns, preferring the civ's own land, then unclaimed
 * land. An unowned transport has nobody to sail it, so anything aboard is otherwise out of play for good. Cargo
 * a plan has claimed stays aboard (the plan is moving it), and `getUnloadDestinations` already applies every
 * unload rule (terrain, occupancy, borders), so this adds no legality of its own.
 */
function releaseUnplannedCargo(
  state: GameState,
  civId: string,
  transportId: string,
  plannedUnitIds: ReadonlySet<string>,
  recoveryUnitIds: ReadonlySet<string>,
): GameState {
  let next = state;
  const preference = (coord: { q: number; r: number }) => {
    const owner = next.map.tiles[hexKey(coord)]?.owner ?? null;
    return owner === civId ? 0 : owner === null ? 1 : 2;
  };
  for (const cargo of getTransportCargo(next, transportId)) {
    if (plannedUnitIds.has(cargo.id) || recoveryUnitIds.has(cargo.id)) continue;
    const destination = [...getUnloadDestinations(next, transportId, cargo.id)]
      .sort((a, b) => preference(a) - preference(b) || hexKey(a).localeCompare(hexKey(b)))[0];
    if (!destination) continue;
    const result = unloadUnitFromTransport(next, transportId, cargo.id, destination);
    if (result.ok) next = result.state;
  }
  return next;
}

/**
 * #1877: a transport no plan holds was left wherever it last stopped, and nothing moved it even while a pirate
 * mothership fired on it three rounds running. When a hostile it can see could strike it next turn, it withdraws
 * to a reachable tile out of that reach. A transport a plan holds is the plan's to move.
 */
function withdrawExposedTransport(state: GameState, civId: string, transportId: string, bus: EventBus): GameState {
  const transport = state.units[transportId];
  if (!transport || transport.hasActed || transport.movementPointsLeft <= 0) return state;
  const anchorage = chooseSaferAnchorage(state, civId, transport);
  if (!anchorage) return state;
  const movement = executeUnitMove(state, transportId, anchorage, { actor: 'ai', civId, bus });
  return movement.ok ? movement.state : state;
}

export function canDeclareWarForPreparedPlan(
  state: GameState,
  prepared: PreparedMajorCivPlan,
  targetCivId: string,
): boolean {
  const plan = state.opponentAI?.majorCivs[prepared.civId]?.primaryPlan
    ?? prepared.portfolio.primaryPlan;
  if (
    !plan
    || !['capture', 'repel', 'raid'].includes(plan.objective)
    || !['advancing', 'attacking'].includes(plan.phase)
    || (state.opponentAI?.migrationGraceRoundsRemaining ?? 0) > 0
    || !prepared.perception.knownCivIds.includes(targetCivId)
  ) {
    return false;
  }
  // Another civilization can sign peace after this round's plans were prepared.
  if (state.civilizations[prepared.civId]?.diplomacy.events.some(event =>
    event.type === 'peace_made' && event.otherCiv === targetCivId && event.turn === state.turn)) return false;
  if (
    plan.reasonCodes.includes('domination-pursuit')
    && !isKnownIndependentDominationTarget(
      buildDominationKnowledge(state, prepared.civId),
      targetCivId,
    )
  ) {
    return false;
  }
  const target = plan.target;
  if (target.kind === 'city') {
    if (state.cities[target.id]?.owner !== targetCivId
      || !prepared.perception.knownCities.some(city => city.id === target.id && city.owner === targetCivId)) return false;
    if (plan.objective === 'capture' && (plan.requiredRoles.transport ?? 0) > 0) {
      return plan.id === prepared.portfolio.primaryPlan?.id && Boolean(prepared.primaryCrossing
        && hasReadyAmphibiousCapture(state, buildKnownPathMap(state, prepared.civId), plan, targetCivId, prepared.primaryCrossing));
    }
    return true;
  }
  if (target.kind === 'unit') {
    return state.units[target.id]?.owner === targetCivId
      && prepared.perception.units.some(unit =>
      unit.id === target.id && unit.owner === targetCivId);
  }
  return false;
}

/**
 * Fortifies every idle land combat unit standing in one of the civ's own cities: a fortified defender fights
 * at +25%, and the AI never fortified, not even the home guard it stations. Runs at the end of the AI's turn,
 * after its plans have moved, so it only touches a unit that has neither moved nor acted this turn and was
 * not going to; moving again clears the fortification.
 */
export function fortifyIdleAIGarrisons(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isHuman) return state;
  const cityTiles = new Set(civ.cities
    .map(cityId => state.cities[cityId])
    .filter(city => city?.owner === civId)
    .map(city => hexKey(city!.position)));
  let next = state;
  for (const unitId of [...civ.units].sort()) {
    const unit = next.units[unitId];
    if (!unit || unit.owner !== civId || unit.isFortified || unit.hasMoved || unit.hasActed || unit.transportId) continue;
    if (!cityTiles.has(hexKey(unit.position)) || !hasAICombatRole(unit.type)) continue;
    if ((UNIT_DEFINITIONS[unit.type]?.domain ?? 'land') !== 'land') continue;
    next = fortifyUnitInState(next, civId, unitId);
  }
  return next;
}

/**
 * Turns between an AI guard's counter-intelligence sweeps of its city. A sweep catches each infiltrator at
 * 40% or more, so sweeping every turn left a rival's spy almost no time in an AI city; one sweep in five
 * turns is still well above the passive detection a spy otherwise risks.
 */
/** Gold an AI keeps after paying to bring a breakaway city home. */
export const AI_REUNIFICATION_GOLD_RESERVE = 50;

export const AI_SWEEP_INTERVAL_TURNS = 5;

/** Unrest pressure at which the AI wants a governor in a city. */
const AI_GOVERNOR_PRESSURE_THRESHOLD = 20;

/**
 * One governor move, when there is no room for another governor: from the governed city that would stay
 * under the AI's governor threshold without its governor (its pressure plus the governor's relief) to the
 * ungoverned city in the most unrest at or over that threshold. Both ends must be past their reassignment
 * lock. The city it leaves stays under the threshold by construction, so it cannot pull the governor back.
 */
export function chooseAiGovernorMove(
  state: GameState,
  civId: string,
  pressureByCityId: ReadonlyMap<string, number>,
): { fromCityId: string; toCityId: string } | null {
  const capacity = getGovernanceCapacity(state, civId).total;
  const load = getGovernanceLoad(state, civId).total;
  // Removing then assigning a governor restores the same load. An empire
  // already over capacity cannot afford the second half of the move.
  if (load > capacity || load + GOVERNOR_LOAD_COST <= capacity) return null;
  const ownCityIds = getOwnedCities(state, civId).map(city => city.id).sort();
  const pressure = (cityId: string) => pressureByCityId.get(cityId) ?? 0;
  const from = ownCityIds
    .filter(cityId => isCityGoverned(state, cityId) && canToggleGovernor(state, civId, cityId))
    .filter(cityId => pressure(cityId) + GOVERNOR_UNREST_RELIEF < AI_GOVERNOR_PRESSURE_THRESHOLD)
    .sort((a, b) => pressure(a) - pressure(b))[0];
  const to = ownCityIds
    .filter(cityId => !isCityGoverned(state, cityId) && canToggleGovernor(state, civId, cityId))
    .filter(cityId => pressure(cityId) >= AI_GOVERNOR_PRESSURE_THRESHOLD)
    .sort((a, b) => pressure(b) - pressure(a))[0];
  return from && to ? { fromCityId: from, toCityId: to } : null;
}

function processAITurnInternal(
  state: GameState,
  civId: string,
  bus: EventBus,
  options: ProcessAITurnInternalOptions = {},
): GameState {
  let preparedForTurn = options.prepared;
  let newState = initializeLegendaryWonderProjectsForAllCities(options.ownsState ? state : structuredClone(state));
  const initialCiv = newState.civilizations[civId];
  if (!initialCiv) return newState;
    let civ = initialCiv;

  const personality = getPersonality(newState, civ.civType ?? 'generic');
  const abandonment = abandonLostLegendaryWonderRace(newState, civId);
  newState = abandonment.state;
  civ = requireIndex(newState.civilizations, civId);
  for (const event of abandonment.lostEvents) {
    bus.emit('wonder:legendary-lost', event);
  }

  const recoveryUnitIds = new Set<string>();
  if (getCivilizationLiveness(newState, civId).reason === 'settler') {
    for (const unit of Object.values(newState.units)) {
      if (unit.owner !== civId || unit.type !== 'settler') continue;
      recoveryUnitIds.add(unit.id);
      if (unit.transportId) recoveryUnitIds.add(unit.transportId);
    }
  }
  const beforeResettlement = newState;
  newState = processAIResettlement(newState, civId, bus, { ownsState: true });
  if (newState !== beforeResettlement) preparedForTurn = undefined;
  civ = requireIndex(newState.civilizations, civId);

  preparedForTurn ??= prepareMajorCivStrategicPlan(
    structuredClone(newState),
    civId,
  );
  // #1087: single per-turn posture lookup, threaded into every reconciled diplomacy call
  // site below -- mirrors ai-production.ts's/ai-research.ts's own #1086 precedent rather
  // than each call site deriving it independently.
  const posture = NATIONAL_INTENT_POSTURE[preparedForTurn.nationalIntent?.current ?? 'develop'];

  // #1066 follow-up: `getIdleExplorerUnitIds` only ever *starts* administrative
  // auto-explore for a genuinely idle combat unit -- nothing ever cleared it once a
  // plan later wanted that same unit. Before #1066's bounded-BFS fix this rarely
  // mattered in practice: the old recency-only chooser reliably ran out of candidates
  // within a few rounds (a local cycle, or every reachable tile threat-blocked), and
  // `applyAutoExploreOrder` clears automation whenever `chooseAutoExploreMove` returns
  // null -- so a wandering unit was routinely handed back to AI control on its own.
  // The BFS fix makes that dead end almost never occur, so a unit this round's
  // assignment now legitimately wants for a plan could otherwise stay stuck
  // auto-exploring forever: `turn-manager.ts`'s per-civ turn-start loop re-issues its
  // exploration move unconditionally every round, consuming its movement before this
  // civ's own tactical dispatch (`processMajorCivStrategicTurn`, below) ever runs.
  // Reclaim explicitly instead of depending on that side effect.
  const assignedThisRound = new Set(Object.values(preparedForTurn.assignments.assignmentsByPlanId).flat());
  for (const unitId of assignedThisRound) {
    const unit = newState.units[unitId];
    if (unit?.automation?.mode === 'auto-explore' || unit?.automation?.mode === 'journey') {
      newState = {
        ...newState,
        units: { ...newState.units, [unitId]: { ...unit, automation: undefined } },
      };
    }
  }
  civ = requireIndex(newState.civilizations, civId);

  // City work focus (#1116 follow-up): unlike minor-civ economy processing
  // (`assignCityFocus(..., posture === 'mobilizing' ? 'production' : ...)` in
  // `minor-civ-economy-system.ts`), no AI code anywhere ever called
  // `assignCityFocus` for a major civ -- every AI city sits at its founding
  // default ('balanced') for the entire game, regardless of what it actually
  // needs. Mirrors that proven, already-shipped pattern for the one signal a
  // major civ already computes per-city and per-round: a city with an active
  // defense plan (`portfolio.defensePlansByCityId`) needs production to field
  // defenders, exactly like a 'mobilizing' minor civ. This intentionally does
  // NOT add a science- or food-leaning focus -- neither has an equivalently
  // direct, already-computed per-city justification, and a science lean in
  // particular risks moving research pacing (`.claude/rules/balance-pacing-and-tech.md`
  // "Pacing Regression Prevention") without the evidence that would require.
  // Only reassigns when the desired focus actually differs from the current
  // one, so this adds no per-round tile-scan cost to an already-settled city
  // (#1069 perf contract).
  for (const cityId of civ.cities) {
    const city = newState.cities[cityId];
    if (!city || city.focus === 'custom') continue;
    const desiredFocus = isDefenseShortOfUnits(preparedForTurn, cityId) ? 'production' : 'balanced';
    if (city.focus === desiredFocus) continue;
    newState = assignCityFocus(newState, cityId, desiredFocus).state;
  }
  civ = requireIndex(newState.civilizations, civId);

  // #1338: a bounded Imperial Levy policy on cities held by recent conquest. Uses
  // the one canonical command and only this civ's own/current information. Only
  // recently-conquered cities are inspected, so this adds no per-round scan cost to
  // an already-settled empire.
  newState = applyAiCityLevyPolicy(newState, civId);
  civ = requireIndex(newState.civilizations, civId);

  // Strategic movement is plan-driven, while settlement remains a shared
  // administrative action using the canonical mutation helper.
  // Skip settlers that are assigned to an active expand plan or en route on a journey to a
  // planned site so they don't settle prematurely at the first legal tile 4 hexes from home (#1901).
  const expandPlan = preparedForTurn.portfolio.primaryPlan?.objective === 'expand'
    ? preparedForTurn.portfolio.primaryPlan
    : null;
  const expandAssignedIds = new Set(
    expandPlan
      ? (preparedForTurn.assignments.assignmentsByPlanId[expandPlan.id] ?? expandPlan.assignedUnitIds)
      : [],
  );
  const settlers = Object.values(newState.units)
    .filter((unit): unit is Unit => unit.owner === civId
      && unit.type === 'settler'
      && !unit.transportId
      && !recoveryUnitIds.has(unit.id));
  // #1866: a journey spends the turn's whole movement, so a settler reaches its site with none left. It founds next
  // turn where it stands; it is not idle, and must not be sent on to whatever site is best this round.
  const settlersWaitingToFound = new Set<string>();
  const warStrikers = visibleWarStrikers(newState, civId);
  for (const settler of settlers) {
    const enRouteJourney = settler.automation?.mode === 'journey'
      && hexKey(settler.position) !== hexKey(settler.automation.destination);
    const assignedToExpand = expandAssignedIds.has(settler.id)
      && expandPlan?.target.kind === 'region'
      && hexKey(settler.position) !== hexKey(expandPlan.target.anchor);
    if (enRouteJourney || assignedToExpand) continue;
    if (!canFoundCityAt(newState, settler.position)) continue;
    // #2133: at war, not where an enemy in sight would strike the city before a defender stands in it.
    if (isFoundingSiteExposed(newState, civId, settler.position, warStrikers)) continue;
    if (!settler.hasActed && settler.movementPointsLeft > 0) {
      newState = foundCityInState(newState, settler.id, bus).state;
      civ = requireIndex(newState.civilizations, civId);
    } else {
      settlersWaitingToFound.add(settler.id);
    }
  }
  newState = sendIdleSettlerToSite(newState, civId, preparedForTurn, new Set([...recoveryUnitIds, ...settlersWaitingToFound]));
  civ = requireIndex(newState.civilizations, civId);

  // Boon choice (#591 MR4) is administrative, not plan-driven -- an AI civ with a
  // founded-but-boonless religion decides immediately, every turn it hasn't yet.
  const ownReligion = Object.values(newState.religions ?? {}).find(r => r.ownerCivId === civId);
  if (ownReligion && ownReligion.boon === undefined) {
    newState = chooseBoon(newState, ownReligion.id, chooseAiBoon(newState, civId));
  }

  // Catastrophe restoration (#526 MR4) is likewise administrative rather than
  // plan-driven — no AIStrategicPlan ever declares a 'worker' required role
  // (frontline/ranged/capture/resource-expedition/naval-combat only), so a
  // worker is never pulled into assignedUnitIds and never reaches
  // processMajorCivStrategicTurn's tactical dispatch. Idle workers assigned by
  // getCrisisRestoreAssignments move toward their tile (via the canonical
  // executeUnitMove helper) and, once there, restore it via applyWorkerAction
  // — the same mutation the human restore_land UI flow calls.
  const crisisRestoreAssignments = getCrisisRestoreAssignments(newState, civId);
  const crisisRestoreWorkerIds = new Set(crisisRestoreAssignments.map(assignment => assignment.workerUnitId));
  for (const assignment of crisisRestoreAssignments) {
    const worker = newState.units[assignment.workerUnitId];
    if (!worker || worker.hasActed || worker.transportId || isWorkerBusy(newState, worker.id)) continue;
    const tile = newState.map.tiles[assignment.tileKey];
    if (!tile) continue;
    if (hexKey(worker.position) === assignment.tileKey) {
      const result = applyWorkerAction(newState, worker.id, 'restore_land');
      if (result.ok) newState = result.state;
    } else if (worker.movementPointsLeft > 0 && assignment.nextStep) {
      const movement = executeUnitMove(newState, worker.id, assignment.nextStep, { actor: 'ai', civId, bus });
      if (movement.ok) newState = movement.state;
    }
  }
  civ = requireIndex(newState.civilizations, civId);

  // Workers are administrative: strategic military plans have no worker role.
  // Crisis dispatch keeps first access; ordinary development plans worthwhile
  // destinations and reserves each site once, while preserving busy construction.
  newState = processWorkerDevelopmentInPlace(newState, civId, bus, crisisRestoreWorkerIds);
  civ = requireIndex(newState.civilizations, civId);

  const applyAdministrativePillage = (onlyUnassigned: boolean): void => {
    const currentCiv = newState.civilizations[civId];
    if (!currentCiv) return;
    const candidates = currentCiv.units
      .map(id => newState.units[id])
      .filter((unit): unit is Unit =>
        !!unit
        && !unit.hasActed
        && !unit.transportId
        && UNIT_DEFINITIONS[unit.type].strength > 0
        && (!onlyUnassigned || !assignedThisRound.has(unit.id)));
    for (const unit of candidates) {
      const current = newState.units[unit.id];
      if (!current || current.hasActed || current.transportId) continue;
      const tile = newState.map.tiles[hexKey(current.position)];
      if (!tile) continue;
      if (tile.owner && !isAtWar(currentCiv.diplomacy, tile.owner)) continue;
      if (!canPillageTile(tile, civId)) continue;
      const result = applyPillageToState(newState, current.id, bus);
      if (result.ok) newState = result.state;
    }
    civ = requireIndex(newState.civilizations, civId);
  };

  // #541 / #1901: pillage for unassigned raiders before auto-explore moves them off the tile,
  // while leaving plan-assigned combat units untouched until after tactical combat/capture/defense runs.
  applyAdministrativePillage(true);

  // #592 MR5: missionary dispatch is administrative, same rationale as worker dispatch
  // above — 'missionary' has no AIStrategicPlan required role and no COMPATIBLE_ROLES
  // fallback in ai-unit-assignment.ts, so it never reaches processMajorCivStrategicTurn's
  // tactical dispatch. Idle missionaries move toward the highest-priority eligible target
  // (own cities not yet following the civ's own faith first, then friendly minor-civ
  // cities) and preach once in range — mirroring the worker move-then-act pattern above.
  if (Object.values(newState.religions ?? {}).some(r => r.ownerCivId === civId)) {
    const idleMissionaries = civ.units
      .map(id => newState.units[id])
      .filter((unit): unit is Unit =>
        !!unit
        && unit.type === 'missionary'
        && !unit.transportId
        && !unit.hasActed
        && (unit.chargesRemaining ?? 0) > 0
        && (unit.missionaryCooldownUntilTurn ?? 0) <= newState.turn);

    for (const missionary of idleMissionaries) {
      const current = newState.units[missionary.id];
      if (!current || current.hasActed) continue;

      const targetCityId = chooseMissionaryDispatchTarget(newState, civId, current);
      if (!targetCityId) continue;
      const targetCity = newState.cities[targetCityId];
      if (!targetCity) continue;

      if (mapDistance(newState.map, current.position, targetCity.position) <= 1) {
        const result = preach(newState, current.id, targetCityId, bus);
        if (result.ok) newState = result.state;
      } else if (current.movementPointsLeft > 0) {
        const path = getOperationalRoute(newState, current, targetCity.position, createOperationalRouting());
        if (path && path.length > 1) {
          // #1934: as for the crisis workers above, `newState` is this turn's own clone.
          const movement = executeUnitMove(newState, current.id, requireIndex(path, 1), { actor: 'ai', civId, bus });
          if (movement.ok) newState = movement.state;
        }
      }
    }
    civ = requireIndex(newState.civilizations, civId);
  }

  // Cargo handling is administrative rather than a competing strategic chase path: put cargo ashore onto
  // hostile land the transport already touches, and release cargo no plan owns (#1693). It never loads.
  const transportHostileOwners = new Set<string>([
    'barbarian',
    ...(newState.settings?.aiContestsBeasts === true ? [BEAST_OWNER] : []),
    ...(civ.diplomacy?.atWarWith ?? []),
  ]);
  addAlwaysHostileOwners(
    newState,
    civId,
    transportHostileOwners,
    newState.settings?.aiContestsBeasts === true,
  );
  for (const [minorCivId, minor] of Object.entries(newState.minorCivs)) {
    if (minor.diplomacy?.atWarWith?.includes(civId)) {
      transportHostileOwners.add(minorCivId);
    }
  }
  const idleTransports = civ.units
    .map(id => newState.units[id])
    .filter((unit): unit is Unit =>
      !!unit
      && !recoveryUnitIds.has(unit.id)
      && UNIT_DEFINITIONS[unit.type]?.domain === 'naval'
      && UNIT_DEFINITIONS[unit.type]?.cargoCapacity !== undefined);
  for (const transport of idleTransports) {
    // Planned transports keep their cargo for tactical landing and embarked assaults (#1901).
    if (assignedThisRound.has(transport.id)) continue;
    let unloaded = false;
    for (const cargo of getTransportCargo(newState, transport.id)) {
      const current = newState.units[cargo.id];
      if (!current || recoveryUnitIds.has(current.id) || current.hasActed || current.movementPointsLeft <= 0) continue;
      const destination = getUnloadDestinations(newState, transport.id, current.id)
        .find(coord => {
          const owner = newState.map.tiles[hexKey(coord)]?.owner;
          return owner !== null && owner !== undefined && transportHostileOwners.has(owner);
        });
      if (!destination) continue;
      const result = unloadUnitFromTransport(newState, transport.id, current.id, destination);
      if (result.ok) {
        newState = result.state;
        civ = requireIndex(newState.civilizations, civId);
        unloaded = true;
      }
    }
    if (unloaded) continue;
    // #1693: this loop used to also LOAD every idle land unit (workers, expeditions, settlers,
    // missionaries) onto any idle transport. Nothing here ever sails a transport, and cargo is only
    // unloaded onto hostile land, so at peace that cargo stayed aboard forever. Embarked units cannot
    // be assigned to a plan, so the plan that wanted them kept ordering more, which were loaded in
    // turn: one late-era AI ended with 144 expeditions, 92 transports and 75 workers idle in port.
    // Loading is the purposeful amphibious plan's job (`ai-tactics` 'load'); here the only
    // administrative duty left is to put ashore cargo that no plan owns.
    newState = releaseUnplannedCargo(newState, civId, transport.id, assignedThisRound, recoveryUnitIds);
    newState = withdrawExposedTransport(newState, civId, transport.id, bus);
    civ = requireIndex(newState.civilizations, civId);
  }

  // #1064 (design section 2.5): passive knowledge never reaches MIN_CITY_CENTER_DISTANCE
  // (city vision is a fixed radius 2; culture-matured territory caps at radius 3), so an
  // isolated civ's expand-site belief layer can never discover a legal site without SOME
  // unit actively exploring. Administrative for the same reason as every loop above: no
  // AIStrategicPlan claims a genuinely idle combat unit, so it never reaches
  // processMajorCivStrategicTurn's tactical dispatch. Reuses the exact player-facing
  // auto-explore mechanism. Placed LAST among the administrative loops: a unit is only
  // offered to exploration once every other administrative system has had first refusal.
  //
  // getIdleExplorerUnitIds already excludes a unit already in auto-explore mode -- once
  // set here, turn-manager.ts's per-civ turn-start loop (the same mechanism the player's
  // own auto-explore button drives) re-issues the move every subsequent round on its own.
  // This loop only INITIATES exploration; it must never re-apply an order to a unit
  // already exploring, or that unit gets moved twice in the same round.
  const homeGuard = stationHomeGuards(newState, civId, new Set([
    ...Object.values(preparedForTurn.assignments.assignmentsByPlanId).flat(),
    ...preparedForTurn.assignments.recoveryUnitIds,
    ...Object.keys(preparedForTurn.portfolio.upgradeRoutesByUnitId),
  ]));
  newState = homeGuard.state;
  const homeGuardUnitIds = homeGuard.guardUnitIds;

  // #1866: a ship that ran out of endurance with no plan to steer it home sails home here (`rankWithdrawals` only
  // reaches ships a plan owns). One late-era submarine otherwise sat one hex outside port range for 140 rounds.
  const homewardShipIds = new Set<string>();
  for (const unitId of civ.units) {
    if (assignedThisRound.has(unitId)) continue;
    const homeward = chooseIdleDepletedShipReturn(newState, unitId);
    if (homeward?.kind !== 'withdraw') continue;
    const move = executeUnitMove(newState, unitId, homeward.destination, { actor: 'ai', civId, bus });
    if (!move.ok) continue;
    newState = move.state;
    homewardShipIds.add(unitId);
  }
  // #1934: and a wounded land unit no plan owns walks home when it cannot heal where it stands.
  newState = startRecoveryJourneys(newState, civId, new Set(preparedForTurn.assignments.recoveryUnitIds)).state;
  civ = requireIndex(newState.civilizations, civId);

  const pathfinders = startPathfinderJourneys(newState, civId, preparedForTurn.pathfinderJourneys ?? [], assignedThisRound, bus);
  newState = pathfinders.state;
  const journeyingPathfinderIds = pathfinders.journeyingUnitIds;
  civ = requireIndex(newState.civilizations, civId);

  // #1934: a badly wounded unit no plan owns rests instead of exploring (or walking on as an explorer).
  newState = restWoundedIdleUnits(newState, civId, new Set([
    ...Object.values(preparedForTurn.assignments.assignmentsByPlanId).flat(), ...preparedForTurn.assignments.recoveryUnitIds,
    ...Object.keys(preparedForTurn.portfolio.upgradeRoutesByUnitId), ...assignedThisRound, ...homeGuardUnitIds,
    ...homewardShipIds, ...journeyingPathfinderIds,
  ])).state;
  civ = requireIndex(newState.civilizations, civId);
  const idleExplorerIds = getIdleExplorerUnitIds(civ, newState.units, preparedForTurn)
    .filter(unitId => !homeGuardUnitIds.has(unitId) && !homewardShipIds.has(unitId) && !journeyingPathfinderIds.has(unitId));
  const reconnaissance = preparedForTurn.seekNavalReconnaissance && civ.diplomacy.atWarWith.length === 0
    ? chooseNavalReconnaissanceOrder(newState, idleExplorerIds)
    : null;
  if (reconnaissance) {
    const move = executeUnitMove(newState, reconnaissance.unitId, reconnaissance.to, { actor: 'ai', civId, bus });
    if (move.ok) newState = move.state;
  }
  for (const unitId of idleExplorerIds) {
    const current = newState.units[unitId];
    // Administrative exploration supports nearby settlement sites. Naval reconnaissance
    // has its own availability rules and never puts a warship on the standing land order.
    if (!current || current.hasActed || UNIT_DEFINITIONS[current.type].domain === 'naval') continue;
    newState = {
      ...newState,
      units: {
        ...newState.units,
        [current.id]: {
          ...current,
          automation: { mode: 'auto-explore', startedTurn: newState.turn, lastTargets: [] },
        },
      },
    };
    const explored = applyAutoExploreOrder(newState, unitId, { bus, leash: computeAdministrativeExploreLeash(newState, unitId) ?? undefined });
    if (explored) newState = explored.state;
  }
  civ = requireIndex(newState.civilizations, civId);

  const strategicTurn = processMajorCivStrategicTurnInPlace(
    newState,
    preparedForTurn,
    bus,
    { excludedUnitIds: recoveryUnitIds },
  );
  newState = strategicTurn.state;
  // Plan-assigned combat units that moved onto a pillageable tile without spending their action may now pillage (#1901).
  applyAdministrativePillage(false);
  newState = processAIResourceMarketplace(newState, civId);
  newState = applyAIExportPolicies(newState, civId);
  civ = requireIndex(newState.civilizations, civId);
  const administrativePerception = preparedForTurn.perception;

  newState = applyPirateAiResponse(newState, civId, bus);
  civ = requireIndex(newState.civilizations, civId);

  // Pursue assigned economic chain steps before discretionary spending.
  newState = applyAiMinorCivQuestPayments(newState, civId, bus);
  civ = requireIndex(newState.civilizations, civId);

  // --- Handle trade-unit route establishment (all trade-role types: caravan +
  // Trade Routes Overhaul (#553 MR1/4) Naval Trader line) ---
  const idleCaravans = (civ.units ?? [])
    .map(id => newState.units[id])
    .filter((u): u is Unit => !!u && hasAITradeRole(u.type) && !u.committedToRouteId);

  const routeDemand = getAITradeRouteDemand(newState, civId);
  let establishedThisTurn = 0;
  for (const caravan of idleCaravans) {
    if (establishedThisTurn >= routeDemand) break;
    // Prefer a known, permitted supplier that actually has the missing resource offer.
    const preferredDestinationId = getAITradeDestination(newState, civId, caravan.id);
    // Try domestic cities first (own city), then foreign
    const ownCities: City[] = civ.cities.map(id => newState.cities[id]).filter((c): c is City => !!c);
    const knownForeignCityIds = new Set(
      administrativePerception.knownCities
        .filter(city => city.owner !== civId && city.position !== null)
        .map(city => city.id),
    );
    const foreignCities = Object.values(newState.cities).filter(city =>
      city.owner !== civId
      && (!knownForeignCityIds || knownForeignCityIds.has(city.id)));
    const assignedDestinationIds = new Set(Object.values(newState.minorCivs)
      .map(minorCiv => minorCiv.activeQuests[civId])
      .flatMap(quest => quest?.target.type === 'trade_route'
        ? [newState.minorCivs[quest.target.minorCivId]?.cityId]
        : [])
      .filter((cityId): cityId is string => Boolean(cityId)));
    const candidates: City[] = [...ownCities, ...foreignCities].sort((left, right) => {
      const leftPreferred = left.id === preferredDestinationId ? 1 : 0;
      const rightPreferred = right.id === preferredDestinationId ? 1 : 0;
      if (leftPreferred !== rightPreferred) return rightPreferred - leftPreferred;
      return Number(assignedDestinationIds.has(right.id)) - Number(assignedDestinationIds.has(left.id));
    });
    for (const candidate of candidates) {
      if (!canAssignAITradeRoute(newState, civId, caravan.id, candidate.id)) continue;
      const routeResult = establishQuestAwareRoute(newState, caravan.id, candidate.id, { automated: true });
      if (!routeResult.ok) continue;
      newState = routeResult.state;
      // #1509 MR12: a foreign AI route may carry the same conservative procurement terms a human
      // chooses. The shared loader buys only at the supplier, within the visible offer and budget.
      if (candidate.owner !== civId) {
        newState = refreshMarketOffers(newState);
        const terms = getAIProcurementTerms(newState, civId, candidate.id);
        if (terms) newState = setRouteProcurement(newState, routeResult.route.id, terms);
      }
      emitMinorCivQuestTransitions(bus, routeResult.questTransitions);
      const currentRoute = newState.marketplace?.tradeRoutes.find(route => route.id === routeResult.route.id)
        ?? routeResult.route;
      bus.emit('trade:route-created', { route: currentRoute });
      establishedThisTurn++;
      civ = requireIndex(newState.civilizations, civId);
      break;
    }
  }

  for (const expedition of civ.units
    .map(id => newState.units[id])
    .filter((unit): unit is Unit =>
      unit?.type === 'expedition' && !unit.hasActed && !unit.hasMoved)) {
    if (canEstablishOutpost(newState, expedition.id)) {
      newState = performEstablishOutpost(newState, expedition.id);
      civ = requireIndex(newState.civilizations, civId);
    }
  }

  // --- Handle expedition outpost establishment ---
  // --- Handle research (personality-driven) ---
  civ.techState.researchQueue ??= [];
  const research = applyAIResearch(
    newState,
    civId,
    preparedForTurn,
    personality,
  );
  newState = research.state;
  civ = requireIndex(newState.civilizations, civId);
  if (research.startedTechId) {
    bus.emit('tech:started', { civId, techId: research.startedTechId });
  }

  // --- Handle city production (personality-driven) ---
  for (const cityId of civ.cities) {
    const city = newState.cities[cityId];
    if (!city || city.unrestLevel === 0) continue;
    const appeaseResult = appeaseFaction(newState, cityId, civId);
    if (appeaseResult.success) {
      newState = appeaseResult.state;
    }
  }

  // #927 Rung 6: AI Federal Autonomy. Deterministic, no hidden information —
  // reads only this civ's own cities and economy status. Never auto-disables
  // (a compact/low-pressure civ simply never enables it, so no separate
  // "disable when no longer needed" branch is required); never toggles when
  // locked, so it cannot thrash every turn.
  if (civ.techState.completed.includes(FEDERALISM_TECH_ID)
    && civ.federalismEnabled !== true
    && canToggleFederalism(newState, civId)) {
    const economyStatus = getEconomyStatusForCiv(newState, civId);
    const federalismContext = createUnrestEvaluationContext();
    federalismContext.economyStatusByCivId?.set(civId, economyStatus);
    const pressuredOverextendedCities = civ.cities.filter(cityId => {
      const city = newState.cities[cityId];
      if (!city) return false;
      return getUnrestPressureBreakdown(cityId, newState, undefined, federalismContext)
        .some(row => row.label === 'Empire overextension' && row.amount > 0);
    }).length;
    if (pressuredOverextendedCities >= 2 && economyStatus.strainLevel !== 'critical') {
      const toggled = setFederalismStance(newState, civId, true);
      if (toggled.success) newState = toggled.state;
    }
    civ = requireIndex(newState.civilizations, civId);
  }

  // #987: AI governance policies. Table-driven over GOVERNANCE_POLICY_DEFINITIONS —
  // never a policy-id branch. A policy that relieves pressure (negative
  // pressureAmount) is worth its load cost once the empire is meaningfully
  // pressured; a policy that adds pressure is only adopted when the empire has
  // slack (comfortably under pressure, economy not in critical strain) to
  // absorb its cost. Recheck capacity after each adoption in the same turn.
  const governanceOwnedCityIds = getOwnedCities(newState, civId).map(city => city.id);
  if (governanceOwnedCityIds.length > 0) {
    const economyStatus = getEconomyStatusForCiv(newState, civId);
    const governanceContext = createUnrestEvaluationContext();
    governanceContext.economyStatusByCivId?.set(civId, economyStatus);
    const averagePressure = governanceOwnedCityIds.reduce((sum, cityId) => sum + computeUnrestPressure(cityId, newState, undefined, governanceContext), 0) / governanceOwnedCityIds.length;
    const pressured = averagePressure >= 20;
    for (const policy of GOVERNANCE_POLICY_DEFINITIONS) {
      const active = isGovernancePolicyActive(newState, civId, policy.id);
      const shouldBeActive = policy.pressureAmount < 0
        ? pressured
        : !pressured && economyStatus.strainLevel !== 'critical';
      if (shouldBeActive !== active && getGovernancePolicyEligibility(newState, civId, policy.id, shouldBeActive).ok) {
        const toggled = setGovernancePolicy(newState, civId, policy.id, shouldBeActive);
        if (toggled.success) newState = toggled.state;
      }
    }
    civ = requireIndex(newState.civilizations, civId);
  }

  // #928: AI governor assignment. Cities are considered in descending pressure order so scarce capacity
  // goes to the worst city first; capacity/lock validation inside assignGovernor is the only gate, same as
  // the governance-policy block above. With no room left, chooseAiGovernorMove may move one governor a turn
  // from a city that no longer needs it (thrash-free: see that function).
  const governorOwnedCityIds = getOwnedCities(newState, civId).map(city => city.id);
  if (governorOwnedCityIds.length > 0) {
    const governorContext = createUnrestEvaluationContext();
    const pressureByCityId = new Map(governorOwnedCityIds.map(cityId => [cityId, computeUnrestPressure(cityId, newState, undefined, governorContext)]));
    const candidateCityIds = governorOwnedCityIds
      .filter(cityId => (pressureByCityId.get(cityId) ?? 0) >= AI_GOVERNOR_PRESSURE_THRESHOLD)
      .filter(cityId => !isCityGoverned(newState, cityId))
      .filter(cityId => canToggleGovernor(newState, civId, cityId))
      .sort((a, b) => (pressureByCityId.get(b) ?? 0) - (pressureByCityId.get(a) ?? 0));
    for (const cityId of candidateCityIds) {
      const capacity = getGovernanceCapacity(newState, civId).total;
      const load = getGovernanceLoad(newState, civId).total;
      if (load + GOVERNOR_LOAD_COST > capacity) break;
      const assigned = assignGovernor(newState, civId, cityId);
      if (assigned.success) newState = assigned.state;
    }
    const move = chooseAiGovernorMove(newState, civId, pressureByCityId);
    if (move) {
      const moved = moveGovernor(newState, civId, move.fromCityId, move.toCityId);
      if (moved.success) newState = moved.state;
    }
    civ = requireIndex(newState.civilizations, civId);
  }

  for (const cityId of civ.cities) {
    const city = newState.cities[cityId];
    if (!city || city.productionQueue.length > 0) continue;
    const activeWonderBuilds = Object.values(newState.cities).filter(candidate =>
      candidate.owner === civId && candidate.productionQueue[0]?.startsWith('legendary:'),
    ).length;
    if (activeWonderBuilds >= 2) continue;

    // #1934: only a wonder with a ready-to-build project here can be started, and the eligibility check (which
    // seeds a copy of the whole project table) changes no state, so a city with none skips it.
    const readyWonderIds = new Set<string>();
    for (const project of Object.values(newState.legendaryWonderProjects ?? {})) {
      if (project.ownerId === civId && project.cityId === cityId && project.phase === 'ready_to_build') {
        readyWonderIds.add(project.wonderId);
      }
    }
    if (readyWonderIds.size === 0) continue;

    const wonderCandidates = getEligibleLegendaryWonders(newState, civId, cityId)
      .filter(wonderId => readyWonderIds.has(wonderId))
      .sort((left, right) =>
        scoreLegendaryWonderOpportunity(newState, civId, cityId, right)
        - scoreLegendaryWonderOpportunity(newState, civId, cityId, left),
      );

    if (wonderCandidates.length > 0) {
      newState = startLegendaryWonderBuild(newState, civId, cityId, requireIndex(wonderCandidates, 0), bus);
    }
  }
  // An earlier actor can declare war after planning. Free any spy queue head
  // before choosing production or buying the current head.
  const deferSpies = blocksSpyProcurement(
    civ.diplomacy.atWarWith,
    preparedForTurn.portfolio.primaryPlan,
    preparedForTurn.nationalIntent.current,
  );
  if (deferSpies) newState = releaseAISpyQueueHeads(newState, civId);
  const productionDemands = preparedForTurn.forceDemands.filter(demand =>
    !(deferSpies && demand.role === 'espionage')
    && !(civ.diplomacy.atWarWith.length > 0
      && demand.sourcePlanIds.includes(NAVAL_RECONNAISSANCE_SOURCE_ID)));
  newState = applyAIProduction(
    newState,
    civId,
    productionDemands,
    personality,
  );
  civ = requireIndex(newState.civilizations, civId);
  // #1688: gold spending runs after production, and a purchase completes the queue's only item. Refill every
  // queue a purchase emptied in this same turn, or `processCity` discards that city's output for the round.
  const headsBeforeSpending = civ.cities.flatMap(cityId => {
    const head = newState.cities[cityId]?.productionQueue[0];
    return head ? [{ cityId, purchasedItemId: head }] : [];
  });
  newState = applyAIGoldSpending(newState, civId, bus);
  newState = applyAIFuelConservation(newState, civId);
  const spentState = newState;
  newState = refillAIQueuesEmptiedByPurchase(
    spentState,
    civId,
    headsBeforeSpending.filter(entry => spentState.cities[entry.cityId]?.productionQueue.length === 0),
    productionDemands,
    personality,
  );
  // #1693: a Grand Contest gift comes from gold left after purchases, never ahead of them: after this round's
  // purchases and after the refill, so the gift also keeps the price of each city's next head.
  newState = applyAIGrandContestDonations(newState, civId, bus);
  civ = requireIndex(newState.civilizations, civId);

  // --- Handle diplomacy ---
  if (civ.diplomacy) {
    newState = updateAndRefreshVisibility(newState, civId);
    for (const contact of syncCivilizationContactsFromVisibility(newState, civId)) {
      bus.emit('civilization:first-contact', contact);
    }
    civ = requireIndex(newState.civilizations, civId);
    const perception = administrativePerception;
    // #1027: computed once here and reused for every diplomacy-era-gated call
    // below (`evaluateDiplomacy`, the direct `getAvailableActions` re-check).
    // Both used to receive `newState.era` (World Age) instead -- a laggard AI
    // could unlock treaties an equally-behind human could not.
    const civilizationEra = resolveCivilizationEra(civ.techState.completed);
    const {
      self: selfStrength,
      others: otherStrengths,
    } = buildDiplomaticStrengthEstimates(
      perception,
      civilizationEra,
    );
    // #1693: one derivation, shared with the planner's war-intent check (`getPersonalityWarTargets`).
    const diplomacyContext = buildDiplomacyContexts(newState, civId, perception);

    const strategicDeterrenceCautionWeight =
      OPPONENT_CHALLENGE_PROFILES[resolveOpponentChallenge(newState)].strategicDeterrenceCautionWeight;
    const civHasArmsControlTreaty = hasArmsControlTreaty(newState, civId);
    const actorHasKnownCapability = hasManhattanProject(newState, civId);
    const warGoalStatusByCiv: Record<string, ReturnType<typeof getWarGoalStatus>> = {};
    for (const opponentId of civ.diplomacy.atWarWith) {
      warGoalStatusByCiv[opponentId] = getWarGoalStatus(newState, civId, opponentId);
    }

    let decisions = evaluateDiplomacy(
      personality,
      civ.diplomacy,
      civ.techState.completed,
      civilizationEra,
      otherStrengths,
      selfStrength,
      newState.turn,
      diplomacyContext,
      strategicDeterrenceCautionWeight,
      civHasArmsControlTreaty,
      actorHasKnownCapability,
      posture,
      warGoalStatusByCiv,
    );
    {
      const plannedWarTarget = preparedForTurn.perception.knownCivIds
        .find(targetCivId =>
          canDeclareWarForPreparedPlan(
            newState,
            preparedForTurn,
            targetCivId,
          ));
      const openingRuleAllowsWar = plannedWarTarget
        ? newState.turn > 5
          || decisions.some(decision =>
            decision.action === 'declare_war'
            && decision.targetCiv === plannedWarTarget)
        : false;
      decisions = decisions.filter(decision =>
        decision.action !== 'declare_war');
      if (
        plannedWarTarget
        && openingRuleAllowsWar
        && getAvailableActions(
          civ.diplomacy,
          plannedWarTarget,
          { completedTechs: civ.techState.completed, civilizationEra, hasArmsControlTreaty: civHasArmsControlTreaty },
        ).includes('declare_war')
      ) {
        decisions.push({
          action: 'declare_war',
          targetCiv: plannedWarTarget,
        });
      }
    }
    {
      const knowledge = buildDominationKnowledge(newState, civId);
      const counterplayAction = chooseDominationCounterplayDiplomacyAction(
        knowledge,
        perception.knownCivIds
          .filter(targetCivId => hasMetCivilization(newState, civId, targetCivId))
          .map(targetCivId => {
            const actions = getAvailableActions(
              civ.diplomacy,
              targetCivId,
              {
                completedTechs: civ.techState.completed,
                civilizationEra,
                hasArmsControlTreaty: civHasArmsControlTreaty,
              },
            );
            return {
              civId: targetCivId,
              canRequestPeace: actions.includes('request_peace')
                && !getPendingPeaceRequestForPair(newState, civId, targetCivId),
              canOfferAlliance: actions.includes('alliance')
                && !hasPendingTreatyProposalBetween(newState, civId, targetCivId, 'alliance'),
            };
          }),
      );
      if (counterplayAction) {
        const action = counterplayAction.kind === 'peace' ? 'request_peace' : 'alliance';
        if (!decisions.some(decision =>
          decision.action === action && decision.targetCiv === counterplayAction.targetCivId)) {
          decisions.push({ action, targetCiv: counterplayAction.targetCivId });
        }
      }
    }

    {
      // #1334: one generic tribute-demand candidate per round, through the same legality a human is asked. A target the
      // civ is about to fight, make peace with or ally is never also coerced.
      const handledTargets = new Set(decisions.map(decision => decision.targetCiv));
      const tributeTarget = chooseTributeDemandTarget(newState, civId, perception, handledTargets);
      if (tributeTarget) decisions.push({ action: 'demand_tribute', targetCiv: tributeTarget });
    }

    {
      // A city that broke away from this civ and is ready to come home is bought back when the civ can pay and
      // still keep a reserve; the price is the same quote the player is offered.
      for (const breakawayId of Object.keys(newState.civilizations).sort()) {
        if (newState.civilizations[breakawayId]?.breakaway?.originOwnerId !== civId) continue;
        const quote = getReabsorbQuote(newState, civId, breakawayId);
        if (quote.ok && requireIndex(newState.civilizations, civId).gold - quote.cost >= AI_REUNIFICATION_GOLD_RESERVE) {
          decisions.push({ action: 'reabsorb_breakaway', targetCiv: breakawayId });
        }
      }
    }

    for (const decision of decisions) {
      const currentDiplomacy = newState.civilizations[civId]?.diplomacy;
      if (!currentDiplomacy) {
        continue;
      }
      // Issue #435 guard: never write treaties or war records against an unmet
      // civ — those records count as contact evidence and mass-discover civs.
      if (!hasMetCivilization(newState, civId, decision.targetCiv)) {
        continue;
      }
      // #1221: decisions were chosen as a batch from a snapshot, but each one runs against the state the earlier
      // ones left behind. Re-ask the same eligibility the player's executor enforces before writing anything;
      // a decision that is no longer legal is dropped, never forced through a bilateral writer.
      if (!resolveDiplomaticAction(newState, civId, decision.targetCiv, decision.action).ok) {
        continue;
      }
      switch (decision.action) {
        case 'declare_war':
          if (!canDeclareWarForPreparedPlan(
            newState,
            preparedForTurn,
            decision.targetCiv,
          )) {
            break;
          }
          {
            const beforeWar = newState;
            newState = declareMajorWar(newState, civId, decision.targetCiv, bus);
            if (newState === beforeWar) break;
            newState = rememberOvermatchedWar(newState, civId, decision.targetCiv, newState.opponentAI?.majorCivs[civId]?.primaryPlan ?? preparedForTurn.portfolio.primaryPlan);
            bus.emit('diplomacy:war-declared', { attackerId: civId, defenderId: decision.targetCiv, opponentKind: resolveOpponentKind(decision.targetCiv) });
            // #988: the AI states a purpose for a war it just started, from
            // only what it has perceived/knows publicly -- never omniscient
            // enemy state. A minor-civ target has no war-goal support (yet);
            // this only fires for major-civ opponents.
            if (resolveOpponentKind(decision.targetCiv) === 'major') {
              const goalChoice = chooseWarGoal({
                posture,
                map: newState.map,
                opponentHasOverlord: newState.civilizations[decision.targetCiv]?.diplomacy.vassalage.overlord != null,
                actorIsVassal: newState.civilizations[civId]?.diplomacy.vassalage.overlord != null,
                ownCapitalPosition: getCapitalCity(newState, civId)?.position ?? null,
                knownEnemyCities: perception.knownCities.filter(city => city.owner === decision.targetCiv),
                // #989: derived purely from civId's OWN war/diplomacy records
                // with this exact opponent -- never a global/hidden fact.
                isRecognizedRival: getRivalryProfile(newState, civId, decision.targetCiv).status === 'rival',
              });
              if (goalChoice) {
                newState = declareWarGoal(newState, civId, decision.targetCiv, goalChoice.kind, goalChoice.targetCityId, newState.turn);
              }
            }
          }
          // #526 MR7 Task 7.1: AI-declarer parity -- an AI that happens to declare war
          // on a crisis-struck civ eats the same opportunistic-war reputation penalty a
          // human would (accepted design note; teaching AI war-scoring to avoid this
          // timing is out of scope for this arc).
          newState = applyOpportunisticWarPenaltyIfCrisisStruck(newState, civId, decision.targetCiv, bus);
          break;
        case 'request_peace':
          newState = proposeTreatyAgreement(newState, civId, decision.targetCiv, 'peace', bus);
          break;
        case 'non_aggression_pact':
        case 'trade_agreement':
        case 'open_borders':
        case 'alliance':
        case 'arms_control_pact': {
          newState = proposeTreatyAgreement(newState, civId, decision.targetCiv, decision.action, bus);
          break;
        }
        case 'demand_tribute':
          newState = applyDiplomaticAction(newState, civId, decision.targetCiv, 'demand_tribute', bus).state;
          break;
        case 'reabsorb_breakaway':
          newState = applyDiplomaticAction(newState, civId, decision.targetCiv, 'reabsorb_breakaway', bus).state;
          break;
      }
    }

    // #988: convert decisive military advantage into the actual
    // force_vassalage goal via a real settlement offer -- ordinary combat
    // alone can never satisfy this goal (see war-goal-system.ts's
    // getWarGoalStatus: it is only 'satisfied' once the opponent's
    // vassalage.overlord is actually set, which only a settlement can do).
    for (const opponentId of newState.civilizations[civId]?.diplomacy.atWarWith ?? []) {
      const goal = newState.civilizations[civId]?.diplomacy.warGoals?.[opponentId];
      if (goal?.kind !== 'force_vassalage') continue;
      if (getWarGoalStatus(newState, civId, opponentId) !== 'active') continue;
      const theirStrength = otherStrengths[opponentId]?.midpoint ?? 0;
      const ownStrength = selfStrength.midpoint;
      const advantage = ownStrength > 0 && theirStrength > 0 ? ownStrength / theirStrength : 1;
      if (advantage < FORCE_VASSALAGE_SETTLEMENT_ADVANTAGE_THRESHOLD) continue;
      const terms = [{ kind: 'vassalize', vassalId: opponentId, overlordId: civId }] as const;
      if (!validateSettlementOffer(newState, civId, opponentId, terms).ok) continue;
      newState = proposeSettlement(
        newState, civId, opponentId, terms,
        bus,
        {
          relationship: getRelationship(requireIndex(newState.civilizations, civId).diplomacy, opponentId),
          targetVisibleStrength: theirStrength,
          proposerVisibleStrength: ownStrength,
        },
      );
    }

    // AI vassalage: offer vassalage if very weak
    const currentVassalCandidate = requireIndex(newState.civilizations, civId);
    const currentCities = getOwnedCityCount(newState, civId);
    const currentMilitary = getVassalageMilitaryCount(newState, civId);
    const eligibleOverlords = Object.fromEntries(Object.entries(otherStrengths).filter(([id]) =>
      getVassalageEligibility(newState, civId, id).ok));
    const vassalageDecision = evaluateVassalage(
      currentVassalCandidate.diplomacy, civilizationEra, selfStrength,
      currentCities, currentMilitary, eligibleOverlords, posture,
    );
    if (vassalageDecision && vassalageDecision.action === 'offer_vassalage') {
      const overlordId = vassalageDecision.targetCiv;
      if (newState.civilizations[overlordId]?.diplomacy) {
        newState = proposeVassalage(newState, civId, overlordId, bus);
      }
    }

    // Vassals cannot make independent treaty, embargo, or league choices.
    const currentDiplomacy = newState.civilizations[civId]?.diplomacy;
    const isCurrentVassal = Boolean(currentDiplomacy?.vassalage.overlord);

    // AI embargo: join embargoes proposed by met allied civs against met targets
    if (!isCurrentVassal && currentDiplomacy && newState.embargoes) {
      for (const embargo of newState.embargoes) {
        if (embargo.participants.includes(civId) || embargo.targetCivId === civId) continue;
        const proposerId = embargo.participants[0];
        if (!proposerId) continue;
        if (
          !hasMetCivilization(newState, civId, proposerId)
          || !hasMetCivilization(newState, civId, embargo.targetCivId)
        ) {
          continue;
        }
        const shouldJoin = evaluateEmbargoResponse(
          personality, currentDiplomacy.relationships, proposerId, embargo.targetCivId, posture,
        );
        if (shouldJoin) {
          newState.embargoes = joinEmbargo(newState.embargoes, embargo.id, civId);
        }
      }
    }

    // AI league: accept league invitations only from met civilizations
    if (!isCurrentVassal && currentDiplomacy && newState.defensiveLeagues) {
      for (const league of newState.defensiveLeagues) {
        if (league.members.includes(civId) || league.members.length === 0) continue;
        if (!league.members.every(memberId => hasMetCivilization(newState, civId, memberId))) continue;
        const shouldJoin = evaluateLeagueResponse(
          personality, currentDiplomacy.relationships, league.members, posture,
        );
        if (shouldJoin) {
          newState.defensiveLeagues = inviteToLeague(newState.defensiveLeagues, league.id, civId);
          bus.emit('diplomacy:league-joined', { leagueId: league.id, civId });
        }
      }
    }

    // #545 MR5: AI strategic-launch doctrine. evaluateStrategicLaunchDecision
    // is the only decision function; executeStrategicLaunch (MR4) is the
    // only execution entry point -- never resolveStrategicStrike directly.
    // Cheap guard first: skip doctrine work entirely for the many civs with
    // no launch platform.
    if (getEligibleStrategicLaunchPlatforms(newState, civId).length > 0) {
      const launchRng = createSimulationRng(newState, {
        domain: 'ai-strategic-launch',
        actorId: civId,
      });
      const targetCityId = evaluateStrategicLaunchDecision(
        newState, civId, resolveOpponentChallenge(newState), launchRng,
      );
      if (targetCityId) {
        const targetCivId = newState.cities[targetCityId]?.owner;
        const result = executeStrategicLaunch(newState, civId, targetCityId);
        if (result.ok && targetCivId) {
          newState = result.state;
          bus.emit('city:strategic-strike', {
            cityId: targetCityId,
            recipientCivId: targetCivId,
            actorCivId: civId,
            goldLost: result.goldLost,
          });
        }
      }
    }
  }

  // --- Minor civ diplomacy ---
  if (newState.minorCivs) {
    newState = applyAiMinorCivPeace(newState, civId, bus, strategicTurn.primaryPlanMadeProgress);
    newState = applyAiCityStateWar(newState, civId, personality, posture, bus);
    newState = applyAiMinorCivReparations(newState, civId, personality, posture);
    newState = applyAiMinorCivGifts(newState, civId, personality, posture);
    civ = requireIndex(newState.civilizations, civId);
  }

  if (shouldAiStationDefensiveSpy(newState, civId)) {
    const capital = getCapitalCity(newState, civId);
    const espState = newState.espionage?.[civId];
    const idleSpy = espState ? Object.values(espState.spies).find(spy => spy.status === 'idle') : undefined;
    if (capital && idleSpy) {
      newState.espionage![civId] = embedSpy(
        requireIndex(newState.espionage!, civId),
        idleSpy.id,
        capital.id,
        capital.position,
      );
      // Remove unit from map — embedded spy goes off-map ('consumed': its espionage record IS the spy now)
      newState = removeUnits(newState, [idleSpy.id], { reason: 'consumed' }).state;
    }
  }

  // A spy guarding one of the civ's cities sweeps it every AI_SWEEP_INTERVAL_TURNS, through the player's own
  // command (which expels whatever it catches).
  for (const guard of Object.values(newState.espionage?.[civId]?.spies ?? {}).sort((a, b) => a.id.localeCompare(b.id))) {
    if (guard.status !== 'embedded') continue;
    if (guard.lastSweepTurn !== undefined && newState.turn - guard.lastSweepTurn < AI_SWEEP_INTERVAL_TURNS) continue;
    const sweep = runCounterIntelSweep(newState, civId, guard.id, bus);
    if (sweep.ok) newState = sweep.state;
  }

  // AI spy movement, infiltration, and mission issuance for infiltrated spies
  if (newState.espionage?.[civId]) {
    // 1) Move idle spy units toward nearest enemy city
    const idleSpyUnits = requireIndex(newState.civilizations, civId).units
      .map(id => newState.units[id])
      .filter((u): u is Unit =>
        !!u
        && isSpyUnitType(u.type)
        && !u.transportId
        && !u.hasActed
        && u.movementPointsLeft > 0);

    for (const spyUnit of idleSpyUnits) {
      // A city this civ already has a spy inside is no target: a second spy would only idle beside it (#1723).
      const civEspForTargets = newState.espionage![civId];
      const candidates = administrativePerception.knownCities
        .filter(city =>
          city.owner !== civId
          && city.position !== null
          && city.confidence !== 'rumored'
          && !hasSpyInsideCity(civEspForTargets, city.id))
        .sort((a, b) => {
          const da = mapDistance(newState.map, spyUnit.position, a.position!);
          const db = mapDistance(newState.map, spyUnit.position, b.position!);
          if (da !== db) return da - db;
          return a.id.localeCompare(b.id);
        });
      if (candidates.length === 0) continue;
      const target = requireIndex(candidates, 0);
      const targetPosition = target.position!;
      // Spies work on a city from the tile next to it; one already there has arrived.
      if (mapDistance(newState.map, spyUnit.position, targetPosition) <= 1) continue;
      const routing = createOperationalRouting();
      const path = getOperationalRoute(newState, spyUnit, targetPosition, routing);
      if (!path || path.length < 2) continue;
      const next = requireIndex(path, 1);
      if (!getKnownOperationalRange(newState, spyUnit, routing).some(coord => hexKey(coord) === hexKey(next))) continue;
      const movement = executeUnitMove(
        newState,
        spyUnit.id,
        next,
        { actor: 'ai', civId, bus },
      );
      if (movement.ok) newState = movement.state;
    }

    // 2) Attempt infiltration when a spy stands next to an enemy city
    const spyIdsThisTurn = requireIndex(newState.civilizations, civId).units.filter(
      id => newState.units[id] && isSpyUnitType(newState.units[id].type),
    );
    for (const spyUnitId of spyIdsThisTurn) {
      const spyUnit = newState.units[spyUnitId];
      if (!spyUnit) continue;
      const cityHere = getInfiltrationTargetCity(newState, spyUnit);
      if (!cityHere) continue;
      const civEspNow = newState.espionage?.[civId];
      if (!civEspNow) continue;
      const spyRec = civEspNow.spies[spyUnitId];
      if (!spyRec || spyRec.status !== 'idle') continue;
      if (hasSpyInsideCity(civEspNow, cityHere.id)) continue;
      const cityCI = newState.espionage?.[cityHere.owner]?.counterIntelligence[cityHere.id] ?? 0;
      const infSeed = `ai-infiltrate-${newState.gameId ?? 'legacy'}-${spyUnitId}-${newState.turn}`;
      const result = attemptInfiltration(civEspNow, spyUnitId, spyUnit.type as UnitType, cityHere.id, cityHere.position, cityCI, infSeed);
      const spyAfterAttempt = requireIndex(result.civEsp.spies, spyUnitId);
      newState.espionage![civId] = {
        ...result.civEsp,
        spies: { ...result.civEsp.spies, [spyUnitId]: { ...spyAfterAttempt, targetCivId: cityHere.owner } },
      };
      if (result.removeUnitFromMap) {
        // An era-1 scout also reports the land around the city, exactly as the player's does.
        if (result.era1ScoutResult !== undefined) {
          const tilesToReveal = resolveMissionResult('scout_area', cityHere.owner, cityHere.id, newState, civId, spyUnitId).tilesToReveal ?? [];
          newState = seeTilesWithOtherEyes(newState, civId, tilesToReveal);
        }
        newState = removeUnits(newState, [spyUnitId], { reason: 'consumed' }).state;
        bus.emit('espionage:spy-infiltrated', { civId, spyId: spyUnitId, cityId: cityHere.id });
      } else if (result.caught) {
        // Caught, not killed: the record stays (status 'captured'), so the unit is consumed, not destroyed.
        newState = removeUnits(newState, [spyUnitId], { reason: 'consumed' }).state;
        bus.emit('espionage:spy-caught-infiltrating', {
          capturingCivId: cityHere.owner, spyOwner: civId, spyId: spyUnitId, cityId: cityHere.id,
        });
      } else {
        // Failed but not caught: the spy lies low where it stands, next to the city.
        newState.units[spyUnitId] = { ...spyUnit, hasActed: true, movementPointsLeft: 0 };
      }
    }

    // 2b) A spy the civ was told was captured, and that is back at work, may have been turned: debrief it before
    // trusting it again. Uses only what the owner was told (`capturedOnTurn`), never whether it really was turned.
    for (const spy of Object.values(requireIndex(newState.espionage!, civId).spies).sort((a, b) => a.id.localeCompare(b.id))) {
      if (spy.capturedOnTurn === undefined || spy.capturedOnTurn <= (spy.lastDebriefTurn ?? -1)) continue;
      const debrief = startDebrief(requireIndex(newState.espionage!, civId), spy.id, newState.turn);
      if (debrief.ok) newState.espionage![civId] = debrief.state;
    }

    // 3) Stationed-inside (infiltrationCityId) spies issue missions
    const civEspForMission = newState.espionage?.[civId];
    if (civEspForMission) {
      // #419 PR 3: an infiltrated spy now follows the same personality/intent ranking as every other AI mission
      // (it used to pick uniformly at random, so a peaceful AI ran cyber attacks as often as a gather_intel).
      // rankAiMissions already excludes sabotage_relief (human-initiated only, #526 MR7); scout_area is a
      // map-reveal mission that is pointless for a spy already inside a city. The first mission the start gate
      // accepts is used, so a refused top choice falls through instead of idling the spy.
      const infiltrationMissions = rankAiMissions(newState, civId).filter(m => m !== 'scout_area');
      if (infiltrationMissions.length > 0) {
        for (const spy of Object.values(civEspForMission.spies)) {
          if (spy.status !== 'stationed' || !spy.infiltrationCityId || spy.currentMission) continue;
          const city = newState.cities[spy.infiltrationCityId];
          if (!city) continue;
          for (const missionType of infiltrationMissions) {
            if (getMissionStartDenial(civEspForMission, spy.id, missionType, city.owner, city.id)
              || getRemoteMissionTargetDenial(newState, civId, missionType, city.owner, city.id)) continue;
            // #419: a full-strength lockout/penalty cannot be improved by repeating
            // the operation, so try the next-best mission instead of wasting this spy.
            if (isOperationEffectFullyActive(newState, missionType, city.owner, city.id)) continue;
            const started = startMissionForCiv(
              newState, civId, spy.id, missionType, undefined, city.owner, city.id,
            );
            if (!started.ok) continue; // not eligible for this mission — try the next best
            newState.espionage![civId] = started.state;
            emitAiMissionStarted(bus, civId, spy.id, started.state);
            break;
          }
        }
      }
    }
  }

  // #419 PR 3: tell the world who struck us while the evidence is fresh (same paired command the player's button uses).
  newState = applyAiGoPublic(newState, civId, bus);

  // Start missions for spies that are actually free to run one (#1722). `embedded`,
  // `captured` and `cooldown` spies can start nothing, so ranking a mission for them only
  // repeated a placed-spy request every round that could never be accepted.
  const espState = newState.espionage?.[civId];
  if (espState) {
    const rankedMissions = rankAiMissions(newState, civId);
    for (const spy of Object.values(espState.spies)) {
      if (spy.currentMission) continue;
      if (!['idle', 'stationed'].includes(spy.status)) continue;
      const target = spy.targetCivId && spy.targetCityId
        ? { civId: spy.targetCivId, cityId: spy.targetCityId }
        : chooseAiSpyTarget(newState, civId, administrativePerception);
      if (!target) continue;
      for (const missionType of rankedMissions) {
        // A placed-spy mission needs the spy already inside a foreign city; a remote-capable
        // one can be run from home. Walking the ranking is what lets a mobile spy work at all
        // when its favourite mission is placed -- a refused top choice falls through instead
        // of idling the spy.
        if (getMissionStartDenial(espState, spy.id, missionType, target.civId, target.cityId)
          || getRemoteMissionTargetDenial(newState, civId, missionType, target.civId, target.cityId)) continue;
        // Repeating a fully active lockout/penalty only overwrites the timer with the same value.
        if (isOperationEffectFullyActive(newState, missionType, target.civId, target.cityId)) continue;
        // #1780: the same remote-target gate as the player's panel (met empire, found city).
        const started = startMissionForCiv(
          newState,
          civId,
          spy.id,
          missionType,
          resolveCivDefinition(newState, newState.civilizations[civId]?.civType ?? '')?.bonusEffect,
          target.civId,
          target.cityId,
        );
        if (!started.ok) continue;
        newState.espionage![civId] = started.state;
        emitAiMissionStarted(bus, civId, spy.id, started.state);
        break;
      }
    }
  }

  // AI capture verdicts: find enemy spies we (civId) captured
  // They live in other civs' spy lists with targetCivId === civId and status === 'captured'
  {
    const captureRng = createSimulationRng(newState, {
      domain: 'ai-capture',
      actorId: civId,
    });
    for (const [victimCivId, victimEsp] of Object.entries(newState.espionage ?? {})) {
      if (victimCivId === civId) continue;
      const capturedByMe = Object.values(victimEsp.spies).filter(
        s => s.status === 'captured' && s.targetCivId === civId,
      );
      for (const capturedSpy of capturedByMe) {
        const rel = civ.diplomacy.relationships[victimCivId] ?? 50;
        const atWar = civ.diplomacy.atWarWith.includes(victimCivId);
        let verdict: 'expel' | 'execute' | 'interrogate';
        if (atWar) {
          verdict = captureRng() < 0.5 ? 'execute' : 'interrogate';
        } else if (rel < 30) {
          verdict = captureRng() < 0.4 ? 'interrogate' : 'expel';
        } else {
          verdict = 'expel';
        }

        const distanceToCity = capturedSpy.infiltrationCityId ? 0 : 1;
        const relPenalty = getSpyCaptureRelationshipPenalty(distanceToCity);

        if (verdict === 'expel') {
          const updatedOwnerEsp = expelSpy(requireIndex(newState.espionage!, victimCivId), capturedSpy.id, 15);
          let expelledSpyId = capturedSpy.id;
          const capital = getCapitalCity(newState, victimCivId);
          const homeTile = capital
            ? findSpyReturnTile(newState, victimCivId, capturedSpy.unitType, capital.position)
            : null;
          if (homeTile) {
            const idCounters = { ...newState.idCounters };
            const newUnit = createUnit(capturedSpy.unitType, victimCivId, homeTile, idCounters);
            expelledSpyId = newUnit.id;
            newState = {
              ...newState,
              idCounters,
              units: { ...newState.units, [newUnit.id]: newUnit },
              civilizations: {
                ...newState.civilizations,
                [victimCivId]: {
                  ...requireIndex(newState.civilizations, victimCivId),
                  units: [...requireIndex(newState.civilizations, victimCivId).units, newUnit.id],
                },
              },
            };
            const { [capturedSpy.id]: _old, ...rest } = updatedOwnerEsp.spies;
            newState = {
              ...newState,
              espionage: {
                ...newState.espionage,
                [victimCivId]: {
                  ...updatedOwnerEsp,
                  spies: { ...rest, [newUnit.id]: { ...requireIndex(updatedOwnerEsp.spies, capturedSpy.id), id: newUnit.id } },
                },
              },
            };
          } else {
            newState = { ...newState, espionage: { ...newState.espionage, [victimCivId]: updatedOwnerEsp } };
          }
          // Bilateral diplomacy: captor's view of victim AND victim's view of captor
          newState = {
            ...newState,
            civilizations: {
              ...newState.civilizations,
              [civId]: {
                ...requireIndex(newState.civilizations, civId),
                diplomacy: recordSpyCaught(modifyRelationship(requireIndex(newState.civilizations, civId).diplomacy, victimCivId, relPenalty), victimCivId, newState.turn),
              },
              [victimCivId]: {
                ...requireIndex(newState.civilizations, victimCivId),
                diplomacy: recordSpyCaught(modifyRelationship(requireIndex(newState.civilizations, victimCivId).diplomacy, civId, relPenalty), civId, newState.turn),
              },
            },
          };
          bus.emit('espionage:spy-expelled', {
            civId: victimCivId,
            spyId: expelledSpyId,
            spyName: capturedSpy.name,
            fromCivId: civId,
            cooldownTurns: 15,
          });
        } else if (verdict === 'execute') {
          newState = {
            ...newState,
            espionage: {
              ...newState.espionage,
              [victimCivId]: executeSpy(requireIndex(newState.espionage!, victimCivId), capturedSpy.id),
            },
            // Bilateral diplomacy
            civilizations: {
              ...newState.civilizations,
              [civId]: {
                ...requireIndex(newState.civilizations, civId),
                diplomacy: recordSpyCaught(modifyRelationship(requireIndex(newState.civilizations, civId).diplomacy, victimCivId, relPenalty * 2), victimCivId, newState.turn),
              },
              [victimCivId]: {
                ...requireIndex(newState.civilizations, victimCivId),
                diplomacy: recordSpyCaught(modifyRelationship(requireIndex(newState.civilizations, victimCivId).diplomacy, civId, relPenalty * 2), civId, newState.turn),
              },
            },
          };
          bus.emit('espionage:spy-executed', {
            executingCivId: civId, spyOwner: victimCivId, spyId: capturedSpy.id, spyName: capturedSpy.name,
          });
        } else {
          // Interrogate: set spy status to 'interrogated' on victim's espionage record
          const victimOwnerEsp = requireIndex(newState.espionage!, victimCivId);
          newState = {
            ...newState,
            espionage: {
              ...newState.espionage,
              [civId]: startInterrogation(requireIndex(newState.espionage!, civId), capturedSpy.id, victimCivId),
              [victimCivId]: {
                ...victimOwnerEsp,
                spies: {
                  ...victimOwnerEsp.spies,
                  [capturedSpy.id]: { ...capturedSpy, status: 'interrogated' as const },
                },
              },
            },
          };
        }
      }
    }
  }

  newState = fortifyIdleAIGarrisons(newState, civId);

  // Update AI visibility
  newState = updateAndRefreshVisibility(newState, civId);
  for (const contact of syncCivilizationContactsFromVisibility(newState, civId)) {
    bus.emit('civilization:first-contact', contact);
  }

  return newState;
}

// #592 MR5: own unconverted cities first, then friendly minor-civ cities — deterministic
// (id-sorted) so repeated runs from the same state produce the same dispatch order.
// "Friendly" mirrors this file's existing hostile-owner convention: not in atWarWith.
function chooseMissionaryDispatchTarget(state: GameState, civId: string, unit: Unit): string | null {
  const civ = state.civilizations[civId];
  if (!civ) return null;

  const ownUnconverted = civ.cities
    .map(id => state.cities[id])
    .filter((city): city is City => !!city && !cityFollowsOwnFaith(state, city))
    .filter(city => isPreachTargetEligible(state, unit, city.id))
    .map(city => city.id)
    .sort();
  if (ownUnconverted.length > 0) return requireIndex(ownUnconverted, 0);

  // A minor-civ city is foreign-owned by definition, so cityFollowsOwnFaith (which
  // compares against city.owner) can never match here -- the correct check is whether
  // the city's cityFaith.religionId already equals civId's OWN religion id directly.
  const ownReligionId = Object.values(state.religions ?? {}).find(r => r.ownerCivId === civId)?.id;
  const friendlyMinorCityIds = Object.values(state.minorCivs ?? {})
    .filter(mc =>
      !mc.isDestroyed
      && hasDiscoveredMinorCiv(state, civId, mc.id)
      && !(civ.diplomacy.atWarWith ?? []).includes(mc.id))
    .map(mc => mc.cityId)
    .filter(cityId => {
      // Don't waste a charge re-preaching a friendly minor city that already follows
      // this civ's own faith -- there's no conversion progress left to make.
      if (ownReligionId && state.cityFaith?.[cityId]?.religionId === ownReligionId) return false;
      return isPreachTargetEligible(state, unit, cityId);
    })
    .sort();
  if (friendlyMinorCityIds.length > 0) return requireIndex(friendlyMinorCityIds, 0);

  return null;
}

export function processAITurn(
  state: GameState,
  civId: string,
  bus: EventBus,
): GameState {
  return processAITurnInternal(state, civId, bus);
}

/**
 * #1693: a city needs production to field defenders only while its defense plan is short of them. Before
 * this any defense plan set production focus, and a camp guard that never moved kept both of a civ's
 * cities on it for 90 rounds.
 */
function isDefenseShortOfUnits(prepared: PreparedMajorCivPlan, cityId: string): boolean {
  const plan = prepared.portfolio.defensePlansByCityId[cityId];
  if (!plan) return false;
  const required = Object.values(plan.requiredRoles).reduce((sum, count) => sum + (count ?? 0), 0);
  return (prepared.assignments.assignmentsByPlanId[plan.id]?.length ?? 0) < required;
}

export function processPreparedAITurn(
  state: GameState,
  prepared: PreparedMajorCivPlan,
  bus: EventBus,
): { state: GameState } {
  return {
    state: processAITurnInternal(state, prepared.civId, bus, {
      prepared,
    }),
  };
}

/**
 * `processPreparedAITurn` without its whole-state clone (#1934): the turn may change `state` in place. Only for a
 * caller that owns `state` outright: nothing else reads it afterwards, it shares no object with a state anyone else
 * holds, and none of it is frozen. The round scheduler clones once per round and then runs every civilization's
 * turn on that one copy, instead of cloning once per civilization; the result is the same as the cloning version.
 */
export function processPreparedAITurnInPlace(
  state: GameState,
  prepared: PreparedMajorCivPlan,
  bus: EventBus,
): { state: GameState } {
  return {
    state: processAITurnInternal(state, prepared.civId, bus, {
      prepared,
      ownsState: true,
    }),
  };
}

// --- AI Espionage Decision Functions ---

export function applyAiCityLevyPolicy(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ) return state;
  let nextState = state;
  const goldPressure = getEconomyStatusForCiv(nextState, civId).strainLevel !== 'none';
  for (const cityId of civ.cities) {
    const city = nextState.cities[cityId];
    if (!city) continue;
    const levied = city.levy === 'light';
    if (!levied && !isCityHeldByRecentConquest(city, nextState)) continue;
    const currentPressure = computeUnrestPressure(cityId, nextState);
    const projectedPressure = levied
      ? currentPressure
      : currentPressure + getProjectedCityLevyUnrestAmount(nextState, city);
    const unrestSafe = projectedPressure < UNREST_TRIGGER_PRESSURE - 4;
    const shouldLevy = !levied && goldPressure && unrestSafe;
    const shouldEnd = levied && (!unrestSafe || !goldPressure);
    if (!shouldLevy && !shouldEnd) continue;
    const result = setCityLevy(nextState, { cityId, actorId: civId, enabled: shouldLevy });
    if (result.ok) nextState = result.state;
  }
  return nextState;
}

/** #1693: `planSideSettlementOrder` (ai-side-settlement.ts) as the `journey` standing order, walked in sight. */
function sendIdleSettlerToSite(
  state: GameState,
  civId: string,
  prepared: PreparedMajorCivPlan,
  recoveryUnitIds: ReadonlySet<string>,
): GameState {
  const order = planSideSettlementOrder(state, civId, prepared.settlementSite, new Set([
    ...Object.values(prepared.assignments.assignmentsByPlanId).flat(),
    ...prepared.assignments.recoveryUnitIds,
    ...recoveryUnitIds,
  ]));
  return startSideSettlerJourney(state, civId, order);
}
