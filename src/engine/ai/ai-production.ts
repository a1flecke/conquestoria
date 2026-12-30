import { requireIndex } from '@/kernel/record-entry';
import type { City, GameState, PersonalityTraits, UnitType } from '@/core/types';
import type { AIStrategicRole } from '@/core/types/ai';
import {
  buildProductionCostContext,
  cityFollowsOwnFaith,
  estimateCityBuildOutput,
  getContextualProductionCost,
  getQueueableProductionForCity,
  getTrainableUnitsForCity,
  isCityProductionLocked,
  resolveCompletionCarry,
} from '@/domain/cities';
import { dispatchEngineCityProduction } from '@/engine/commands';
import {
  BUILDINGS,
  evaluateMaterialFunding,
  getCityMaterialProjection,
  getMaterialRecipe,
  syncCityMaterialCommitment,
} from '@/domain/production';
import { getAvailableTechs, resolveCivilizationEra } from '@/domain/research';
import { directTowardVictory, victoryGrowthScore } from './ai-victory-director';
import {
  getEconomyStatusForCiv,
} from '@/systems/economy-system';
import {
  accrueNativeStockForCompletedRound,
  getCityFuelDemands,
  getCivAvailableResources,
  getCivMaterialLedger,
  getFuelConservationPolicy,
  getFuelRunway,
  setFuelConservationPolicy,
} from '@/domain/resources';
import { isSpyUnitType, UNIT_DEFINITIONS } from '@/domain/roster';
import { canCompleteAirUnitProduction } from '@/systems/air-operations-system';
import type { AIForceDemand } from './ai-unit-assignment';
import { needsFreeQueue, standingSourcesAccept } from './ai-demand-sources';
import { canUnitFulfillAIStrategicRole, getAIStrategicRoles, hasAICombatRole } from '@/domain/units';
import { weightProductionRoles } from './ai-personality';
import { NATIONAL_INTENT_POSTURE } from './ai-national-intent-posture';
import { computeResearchScoringBaseline, getMarginalCivResearchGain } from '@/systems/research-output-system';
import type { ResearchScoringBaseline } from '@/systems/research-output-system';
import { getOwnedCities } from '@/domain/civs';
import { missionaryTargets } from './ai-missionaries';
import { isCityUnheld, isForceEnvelopeFull, isLandSoldierType } from './ai-force-lifecycle';
import { completesFromOwnProduction } from '@/systems/rush-buy-system';
import {
  toProductionAttribution,
  type AIEnqueuedProductionAttribution,
  type AIProductionAttributionTrigger,
  type AIUnitOrderCause,
} from './ai-decision-trace';


export interface AIProductionCandidate {
  itemId: string;
  kind: 'unit' | 'building';
  roles: readonly AIStrategicRole[];
  /** Every candidate is legally plannable; fundability is a separate, per-round fact. */
  plannable: true;
  /** The whole hard recipe is available from this civ's free stock right now. */
  fundableNow: boolean;
  productionTurns: number;
  maintenanceImpact: number;
  roleDemandScore: number;
  economyScore: number;
  researchValueScore: number;
  personalityScore: number;
  emergencyDefenseScore: number;
  citySpecializationScore: number;
  maintenanceRisk: number;
  defensiveEspionageScore: number;
  airDefenseThreatScore: number;
  submarineThreatScore: number;
  carrierCompositionScore: number;
  strategicArsenalValueScore: number;
  unrestReliefScore: number;
  worldRaceScore: number;
  /**
   * What a first school or market is worth to a city whose civilization is behind its era, and what a building adds to
   * the victory it steers for (#2271, #2309).
   */
  growthScore: number;
  fulfilledRole?: AIStrategicRole;
  readonly cause?: AIUnitOrderCause;
  /** Stored production that a useful, fundable alternative could keep in this city. */
  avoidableForfeiture?: number;
  deferForIdleConversion?: true;
  score: number;
  /** What `score` is the sum of. */
  terms: AITerms;
}

const COMBAT_CARGO_ROLES = new Set<AIStrategicRole>([
  'capture',
  'frontline',
  'ranged',
  'siege',
  'mobile',
]);

const UNIQUE_SUPPORT_ROLES = new Set<AIStrategicRole>(['recon', 'detection']);

// A routine worker slot scores 192 before personality, ETA and upkeep. An expedition can score
// around 230 from an active resource plan. A large avoidable loss can defer either request in
// a mature city. Home guard, settlement, emergencies and multi-unit shortages keep their priority.
const PROTECTED_DEMAND_PRIORITY = 60;
const MAX_ROUTINE_DEMAND_FORFEITURE_PENALTY = 240;
const MAX_BUILDING_FORFEITURE_PENALTY = 64;
const MAX_MISSIONARY_FORFEITURE_PENALTY = 24;
const FORFEITURE_TOLERANCE = 10;

/**
 * #1480: how many missionaries one city's worth of faith spread justifies holding at once.
 *
 * A missionary carries 2-3 charges and rests on its own cooldown after preaching, so concurrent
 * coverage — not lifetime production — is the scarce resource. One per city is already more
 * coverage than `directWorkers` can keep busy, and the unit is consumed once its
 * charges run out, so the roster replenishes itself.
 */
const MISSIONARY_SOFT_CAP_PER_CITY = 1;

/**
 * #1480: missionaries this civ already owns plus ones already queued in any of its cities.
 *
 * Queued work must count, or two cities scoring the same round would each add one on top of a
 * count that has not moved yet, and the cap would never bind for a multi-city empire.
 */
function missionarySupply(state: GameState, civId: string): number {
  const civ = state.civilizations[civId];
  if (!civ) return 0;
  const owned = civ.units.filter(unitId => {
    const unit = state.units[unitId];
    return unit !== undefined && getAIStrategicRoles(unit.type).includes('missionary');
  }).length;
  const queued = getOwnedCities(state, civId)
    .filter(city => city.productionQueue.includes('missionary')).length;
  return owned + queued;
}

function cloneDemands(demands: readonly AIForceDemand[]): AIForceDemand[] {
  return demands.map(entry => ({
    ...entry,
    missing: Math.max(0, Math.floor(entry.missing)),
  }));
}

export function hasQueuedAISpy(cities: readonly Pick<City, 'productionQueue'>[]): boolean {
  return cities.some(city => city.productionQueue.some(itemId => isSpyUnitType(itemId as UnitType)));
}

export function releaseAISpyQueueHeads(state: GameState, civId: string): GameState {
  const actor = state.civilizations[civId]?.isHuman
    ? ({ kind: 'automation', civId } as const)
    : ({ kind: 'ai', civId } as const);
  let nextState = state;
  for (const city of getOwnedCities(state, civId)) {
    const head = city.productionQueue[0];
    if (!head || !isSpyUnitType(head)) continue;
    nextState = dispatchEngineCityProduction(nextState, {
      actor,
      cityId: city.id,
      edit: {
        kind: 'remove',
        index: 0,
        expectedQueueRevision: city.productionMaterials?.queueRevision ?? 0,
      },
    }).state;
  }
  return nextState;
}

function validQueuedUnits(
  state: GameState,
  civId: string,
): Array<{ cityId: string; type: UnitType }> {
  const civ = state.civilizations[civId];
  if (!civ) return [];
  const resources = getCivAvailableResources(state, civId);
  return getOwnedCities(state, civId).flatMap(city => {
    // #1506 MR09 task 10: only a materially funded active head is real force supply. A waiting head
    // and every unreserved tail are plans, not completed military demand — otherwise the AI would
    // stop producing a role it has not actually funded yet.
    if (!getCityMaterialProjection(state, city.id).funded) return [];
    const itemId = city.productionQueue[0];
    if (!itemId) return [];
    const trainable = getTrainableUnitsForCity(
      city,
      civ.techState.completed,
      state.map,
      civ.civType,
      resources,
      cityFollowsOwnFaith(state, city),
    ).find(unit => unit.type === itemId);
    return trainable ? [{ cityId: city.id, type: trainable.type }] : [];
  });
}

export function canMeetProductionDemand(
  entry: AIForceDemand,
  cityId: string,
  unitType: UnitType,
  roles: readonly AIStrategicRole[],
  allowFrontlineFallback = false,
): boolean {
  const frontlineFallback = allowFrontlineFallback && entry.role === 'frontline'
    && roles.includes('capture') && (UNIT_DEFINITIONS[unitType].domain ?? 'land') === 'land'
    && canUnitFulfillAIStrategicRole(unitType, entry.role);
  return entry.missing > 0 && (roles.includes(entry.role) || frontlineFallback)
    && (!entry.eligibleUnitTypesByCity || entry.eligibleUnitTypesByCity[cityId]?.includes(unitType) === true)
    && (!entry.landUnitExcludedCityIds?.includes(cityId) || (UNIT_DEFINITIONS[unitType].domain ?? 'land') !== 'land')
    && standingSourcesAccept(entry, unitType);
}

function residualDemands(
  state: GameState,
  civId: string,
  demands: readonly AIForceDemand[],
): AIForceDemand[] {
  const residual = cloneDemands(demands);
  for (const { cityId, type } of validQueuedUnits(state, civId)) {
    const roles = getAIStrategicRoles(type);
    const matching = matchingDemand(cityId, type, roles, residual, true);
    if (matching) matching.missing -= 1;
  }
  return residual;
}

function matchingDemand(
  cityId: string,
  unitType: UnitType,
  roles: readonly AIStrategicRole[],
  demands: readonly AIForceDemand[],
  allowFrontlineFallback = false,
): AIForceDemand | undefined {
  return demands
    .filter(entry => canMeetProductionDemand(entry, cityId, unitType, roles, allowFrontlineFallback))
    .sort((left, right) =>
      right.priority - left.priority
      || right.missing - left.missing
      || left.role.localeCompare(right.role))[0];
}

function countSelectedDemand(
  candidate: AIProductionCandidate,
  residual: AIForceDemand[],
): void {
  const fulfilled = residual.find(entry => entry.role === candidate.fulfilledRole);
  if (fulfilled && fulfilled.missing > 0) fulfilled.missing -= 1;
}

function isEmergencyDemand(demand: AIForceDemand | undefined, cityId: string): boolean {
  return Boolean(
    demand
    && (
      demand.priority >= 500
      || demand.shortfallBySource.some(({ source }) => source.kind === 'defense-overflow'
        ? source.cityId === cityId
        : source.kind === 'plan' && source.planId.includes(cityId) && source.planId.includes('defend'))
    ),
  );
}

import {
  airDefenseThreatScore, carrierCompositionScore, createCityProductionSignals,
  carryReserveContext, defensiveEspionageScore, resetMemoIfStateChanged, reserveContextFor, unrestBaselineFor,
  economyValue, foundationalScienceBuildingScore, getVisibleAirDefenseThreatenedCityIds, missingFoundations,
  projectedBuildingMaintenanceImpact, projectedUnitMaintenanceImpact, reserveAllows,
  strategicArsenalValueScore, submarineThreatScore, unrestReliefScore, worldRaceScore,
  type ProductionPassMemo, type UnrestReliefBaseline,
} from './ai-production-scoring';
import { sumOf, type AITerms } from './ai-decision-why';

export { economyValue };

function recipeFundableNow(state: GameState, civId: string, itemId: string): boolean {
  const lookup = getMaterialRecipe(itemId);
  if (!lookup.known) return false;
  if (lookup.recipe.rows.length === 0) return true;
  return evaluateMaterialFunding(getCivMaterialLedger(state, civId), lookup.recipe).funded;
}

/**
 * A pure one-resource-phase projection: capped native accrual for the next completed round, then
 * the real stable-order active claims. It never reads incoming shipments, future sources, future
 * queue tails or hypothetical imports, and never mutates the real state or its accrual marker.
 */
function projectOneResourcePhase(state: GameState, civId: string): GameState {
  let projected = accrueNativeStockForCompletedRound(state, civId, state.turn + 1);
  for (const cityId of [...(state.civilizations[civId]?.cities ?? [])].sort()) {
    projected = syncCityMaterialCommitment(projected, cityId);
  }
  return projected;
}

function projectedRecipeFundable(state: GameState, civId: string, itemId: string): boolean {
  const lookup = getMaterialRecipe(itemId);
  if (!lookup.known) return false;
  if (lookup.recipe.rows.length === 0) return true;
  const projected = projectOneResourcePhase(state, civId);
  return evaluateMaterialFunding(getCivMaterialLedger(projected, civId), lookup.recipe).funded;
}

function projectedWaitingHeadFundable(state: GameState, civId: string, cityId: string): boolean {
  return getCityMaterialProjection(projectOneResourcePhase(state, civId), cityId).funded;
}

function hasStrategicProductionValue(candidate: AIProductionCandidate): boolean {
  // Repeatable buildings need a reason to replenish them. Ordinary buildings can still be useful
  // when their rank is negative because of build time or upkeep, especially in a new city.
  return candidate.kind !== 'building' || !BUILDINGS[candidate.itemId]?.consumedOnCompletion
    || candidate.strategicArsenalValueScore > 0;
}

function isUsefulProductionCandidate(candidate: AIProductionCandidate): boolean {
  return !candidate.deferForIdleConversion && hasStrategicProductionValue(candidate);
}

/**
 * Selection for useful work: prefer a candidate whose full recipe is fundable now; otherwise keep a
 * legal plan only when the next resource phase can fund the whole recipe. A source-less item is
 * never queued to wait for a shipment that MR09 cannot send.
 */
function pickCandidate(
  state: GameState,
  civId: string,
  cityId: string,
  demands: readonly AIForceDemand[],
  personality: PersonalityTraits,
  baselineMemo?: ProductionPassMemo,
): AIProductionCandidate | undefined {
  const candidates = generateWithResidual(state, civId, cityId, demands, personality, baselineMemo)
    .filter(isUsefulProductionCandidate);
  const fundable = candidates.find(candidate => candidate.fundableNow);
  if (fundable) return fundable;
  return candidates.find(candidate => projectedRecipeFundable(state, civId, candidate.itemId));
}

function researchBaselineFor(state: GameState, civId: string, memo?: ProductionPassMemo): ResearchScoringBaseline {
  if (!memo) return computeResearchScoringBaseline(state, civId);
  resetMemoIfStateChanged(state, memo);
  return (memo.baseline ??= computeResearchScoringBaseline(state, civId));
}

function generateWithResidual(
  state: GameState,
  civId: string,
  cityId: string,
  demands: readonly AIForceDemand[],
  personality: PersonalityTraits,
  baselineMemo?: ProductionPassMemo,
): AIProductionCandidate[] {
  const civ = state.civilizations[civId];
  const city = state.cities[cityId];
  if (!civ || !city || city.owner !== civId) return [];
  // One plannable surface, exactly what `enqueueCityProduction` accepts. This keeps the
  // quantity-aware predecessor retirement (a successor only retires its predecessor when the
  // successor's whole recipe is fundable), so a material-short AI still sees the free alternative.
  const offered = getQueueableProductionForCity(state, cityId);
  if (!offered) return [];
  // #1086: read-only lookup of this civ's already-persisted intent (written back by
  // ai-round-scheduler.ts's writePreparedPortfolios in the same round intent was
  // resolved) -- no new parameter threaded through every production caller.
  const posture = NATIONAL_INTENT_POSTURE[
    state.opponentAI?.nationalIntentByCiv[civId]?.current ?? 'develop'
  ];
  const buildOutput = estimateCityBuildOutput(state, cityId);
  const productionPerTurn = Math.max(1, buildOutput);
  // #1426: an item enqueued into an empty queue starts from the city's stored progress (production carried over from
  // its last completion), so its estimate counts it. With a queue, a candidate would not become the head, so it does not.
  const storedProgress = city.productionQueue.length === 0
    ? Math.max(0, city.productionProgress)
    : 0;
  const turnsToBuild = (cost: number): number =>
    Math.max(1, Math.ceil(Math.max(0, cost - storedProgress) / productionPerTurn));
  // #1069: computed once per city-scoring call and reused across every building candidate below,
  // instead of each candidate independently re-deriving the whole civ's projected research
  // output from scratch. See docs/superpowers/specs/2026-09-15-issue-1069-ai-round-perf-design.md §5.
  const researchBaseline = researchBaselineFor(state, civId, baselineMemo);
  const reserveContext = reserveContextFor(state, civId, baselineMemo);
  let cityUnrestBaseline: UnrestReliefBaseline | undefined;
  const getUnrestBaseline = (): UnrestReliefBaseline =>
    (cityUnrestBaseline ??= unrestBaselineFor(state, civId, baselineMemo));
  const productionCostContext = buildProductionCostContext(state, civId, cityId);
  // #1066: a transport can be justified two ways -- an existing combat-cargo
  // demand (the original "ferry my army overseas" case), or an explicit
  // `transport` demand on its own (the amphibious-objective-routing case,
  // where `resolveObjectiveTravelCandidates` seeds `requiredRoles.transport`
  // directly for a civilian/settler crossing with no combat unit involved).
  const cargoDemand = demands.some(entry =>
    entry.missing > 0 && (COMBAT_CARGO_ROLES.has(entry.role) || entry.role === 'transport'));
  const needsCaptureCapacity = demands.some(entry =>
    entry.missing > 0 && (entry.role === 'capture' || entry.role === 'frontline'));
  const hasCaptureCapacity = civ.units.some(unitId => {
    const unit = state.units[unitId];
    if (!unit) return false;
    const roles = getAIStrategicRoles(unit.type);
    return roles.includes('capture') || roles.includes('frontline');
  }) || validQueuedUnits(state, civId).some(({ type: unitType }) => {
    const roles = getAIStrategicRoles(unitType);
    return roles.includes('capture') || roles.includes('frontline');
  });
  const airDefenseThreatenedCityIds = getVisibleAirDefenseThreatenedCityIds(state, civId);
  const hasEmergencyDemand = demands.some(entry => entry.missing > 0 && isEmergencyDemand(entry, cityId));
  const { hasSubmarineThreat, foundationalScienceBonus, cityIsSafe } = createCityProductionSignals(
    state, civId, cityId, hasEmergencyDemand, airDefenseThreatenedCityIds,
    researchBaseline.cityScience, getAvailableTechs(civ.techState),
  );
  const candidates: AIProductionCandidate[] = [];
  const canAvoidForfeiture = storedProgress > FORFEITURE_TOLERANCE && !isCityProductionLocked(city);
  const forfeitureByItem = new Map<string, { loss: number; maxPenalty: number }>();
  const recordForfeiture = (itemId: string, cost: number, maxPenalty: number): void => {
    if (!canAvoidForfeiture) return;
    // Any positive forfeiture implies the item completes. Costs at or above stored progress
    // cannot exceed the one-turn carry cap, even when the build takes more than one turn.
    const loss = storedProgress > cost
      ? resolveCompletionCarry(storedProgress + buildOutput - cost, buildOutput, undefined).forfeited
      : 0;
    forfeitureByItem.set(itemId, { loss, maxPenalty });
  };

  const supportDemandAllows = (roles: readonly AIStrategicRole[]) =>
    !roles.some(role => UNIQUE_SUPPORT_ROLES.has(role))
    || roles.some(role => demands.some(entry => entry.role === role && entry.missing > 0));
  const hasFundableFrontline = demands.some(entry => entry.role === 'frontline' && entry.missing > 0)
    && offered.units.some(unit => {
      const roles = getAIStrategicRoles(unit.type);
      return roles.includes('frontline') && supportDemandAllows(roles) && recipeFundableNow(state, civId, unit.type);
    });
  // #2309: a civilization with all the units it keeps trains no more soldiers, but for a city in danger with nobody in it.
  const armyComplete = isForceEnvelopeFull(state, civId, reserveContext.status.strainLevel);
  const cityUnheld = armyComplete && isCityUnheld(state, city);
  for (const unit of offered.units) {
    if (UNIT_DEFINITIONS[unit.type].airOperation
      && !canCompleteAirUnitProduction(state, cityId, unit.type).ok) continue;
    const roles = getAIStrategicRoles(unit.type);
    const fulfilled = matchingDemand(cityId, unit.type, roles, demands, !hasFundableFrontline);
    if (!fulfilled) continue;
    // Reconnaissance uses free queues and cannot displace work waiting for materials.
    if (city.productionQueue.length > 0 && needsFreeQueue(fulfilled)) continue;
    if (roles.includes('transport') && !cargoDemand) continue;
    if (
      needsCaptureCapacity
      && !hasCaptureCapacity
      && !roles.includes('capture')
      && !roles.includes('frontline')
      && (roles.includes('siege') || roles.includes('ranged'))
    ) {
      continue;
    }
    if (!supportDemandAllows(roles)) continue;
    const emergency = isEmergencyDemand(fulfilled, cityId);
    if (armyComplete && hasAICombatRole(unit.type) && !(emergency && cityUnheld)) continue;
    const maintenanceImpact = projectedUnitMaintenanceImpact(
      state,
      civId,
      cityId,
      unit.type,
    );
    if (!reserveAllows(state, civId, maintenanceImpact, emergency, 0, reserveContext)) continue;
    const cost = getContextualProductionCost(unit.type, productionCostContext);
    const canDefer = !emergency && fulfilled.missing === 1
      && (fulfilled.priority < PROTECTED_DEMAND_PRIORITY || fulfilled.role === 'resource-expedition');
    recordForfeiture(unit.type, cost, canDefer ? MAX_ROUTINE_DEMAND_FORFEITURE_PENALTY : 0);
    const productionTurns = turnsToBuild(cost);
    const roleDemandScore = fulfilled.missing * 40 + fulfilled.priority / 5;
    const emergencyDefenseScore = emergency ? 10 : 0;
    const personalityScore = weightProductionRoles(personality, roles, posture);
    const citySpecializationScore = city.buildings.includes('barracks')
      && roles.some(role => COMBAT_CARGO_ROLES.has(role))
      ? 2
      : 0;
    const maintenanceRisk = maintenanceImpact;
    const unitSubmarineThreatScore = submarineThreatScore(hasSubmarineThreat, civId, state, unit.type);
    const unitCarrierCompositionScore = carrierCompositionScore(state, civId, unit);
    const terms = {
      'a place the forces lack': roleDemandScore * 4,
      'a city in danger': emergencyDefenseScore * 3,
      'the leader\'s taste': personalityScore,
      'barracks to train in': citySpecializationScore,
      'submarines about': unitSubmarineThreatScore,
      'aircraft for a carrier': unitCarrierCompositionScore,
      'the turns it takes': -productionTurns * 1.5,
      'its upkeep': -maintenanceRisk * 3,
    };
    candidates.push({
      itemId: unit.type,
      kind: 'unit',
      roles,
      plannable: true,
      fundableNow: recipeFundableNow(state, civId, unit.type),
      productionTurns,
      maintenanceImpact,
      roleDemandScore,
      economyScore: 0,
      researchValueScore: 0,
      personalityScore,
      emergencyDefenseScore,
      citySpecializationScore,
      maintenanceRisk,
      defensiveEspionageScore: 0,
      airDefenseThreatScore: 0,
      submarineThreatScore: unitSubmarineThreatScore,
      carrierCompositionScore: unitCarrierCompositionScore,
      strategicArsenalValueScore: 0,
      unrestReliefScore: 0,
      worldRaceScore: 0,
      growthScore: 0,
      fulfilledRole: fulfilled.role,
      cause: { kind: 'demand', shortfallBySource: fulfilled.shortfallBySource },
      score: sumOf(terms),
      terms,
    });
  }

  // #592 MR5 / #1480: missionary production scoring (bounded by MISSIONARY_SOFT_CAP_PER_CITY across owned + queued).
  const civReligion = Object.values(state.religions ?? {}).find(r => r.ownerCivId === civId);
  if (civReligion) {
    const missionaryTrainable = offered.units.some(candidate => candidate.type === 'missionary');
    const ownedCities = civ.cities.filter(id => state.cities[id]?.owner === civId).length;
    // #1934: and never more than the cities one trained here could still convert, or the last ones stand idle for good.
    const missionaryCapacity = Math.min(
      Math.max(1, ownedCities) * MISSIONARY_SOFT_CAP_PER_CITY,
      missionaryTrainable ? missionaryTargets(state, civId, city.position).length : 0,
    );
    const missionaryRoom = missionarySupply(state, civId) < missionaryCapacity;
    if (missionaryTrainable && missionaryRoom) {
      const maintenanceImpact = projectedUnitMaintenanceImpact(state, civId, cityId, 'missionary');
      if (reserveAllows(state, civId, maintenanceImpact, false, 1, reserveContext)) {
        const cost = getContextualProductionCost('missionary', productionCostContext);
        recordForfeiture('missionary', cost, MAX_MISSIONARY_FORFEITURE_PENALTY);
        const productionTurns = turnsToBuild(cost);
        const personalityScore = weightProductionRoles(personality, ['missionary'], posture);
        const fervorWeight = civReligion.boon === 'fervor' ? 2 : 1;
        const terms = {
          'cities to convert': 6 * fervorWeight,
          'the leader\'s taste': personalityScore,
          'the turns it takes': -productionTurns * 1.5,
          'its upkeep': -maintenanceImpact * 3,
        };
        candidates.push({
          itemId: 'missionary',
          kind: 'unit',
          roles: ['missionary'],
          plannable: true,
          fundableNow: recipeFundableNow(state, civId, 'missionary'),
          productionTurns,
          maintenanceImpact,
          roleDemandScore: 0,
          economyScore: 0,
          researchValueScore: 0,
          personalityScore,
          emergencyDefenseScore: 0,
          citySpecializationScore: 0,
          maintenanceRisk: maintenanceImpact,
          defensiveEspionageScore: 0,
          airDefenseThreatScore: 0,
          submarineThreatScore: 0,
          carrierCompositionScore: 0,
          strategicArsenalValueScore: 0,
          unrestReliefScore: 0,
          worldRaceScore: 0,
          growthScore: 0,
          cause: { kind: 'faith-spread' },
          score: sumOf(terms),
          terms,
        });
      }
    }
  }

  const challenge = state.opponentChallenge;
  const researchWeight = challenge === 'veteran' ? 1.85 : challenge === 'standard' ? 1.5 : 1.25;
  const directive = cityIsSafe && offered.buildings.length > 0
    ? (baselineMemo ? baselineMemo.directive ??= directTowardVictory(state, civId, personality) : directTowardVictory(state, civId, personality))
    : null;
  const foundations = missingFoundations(city);
  const civOutput = {
    science: Object.values(researchBaseline.cityScience).reduce((sum, science) => sum + science, 0),
    gold: reserveContext.status.grossGoldIncome,
  };
  for (const building of offered.buildings) {
    const researchGain = getMarginalCivResearchGain(state, civId, cityId, building.id, researchBaseline);
    const researchValueScore = researchGain * researchWeight;
    const economyScore = economyValue(building.id, researchValueScore, challenge);
    const maintenanceImpact = projectedBuildingMaintenanceImpact(state, civId, cityId, building.id);
    if (!reserveAllows(state, civId, maintenanceImpact, false, economyScore, reserveContext)) continue;
    const cost = getContextualProductionCost(building.id, productionCostContext);
    recordForfeiture(building.id, cost, MAX_BUILDING_FORFEITURE_PENALTY);
    const productionTurns = turnsToBuild(cost);
    const personalityScore = weightProductionRoles(personality, [], posture);
    const citySpecializationScore = building.category === city.focus ? 1 : 0;
    const maintenanceRisk = maintenanceImpact;
    const buildingDefensiveScore = defensiveEspionageScore(state, civId, cityId, building.id);
    const buildingAirDefenseScore = airDefenseThreatScore(
      airDefenseThreatenedCityIds,
      cityId,
      building.id,
    );
    const buildingStrategicArsenalScore = strategicArsenalValueScore(state, civId, building.id);
    const buildingUnrestReliefScore = unrestReliefScore(state, civId, cityId, building.id, getUnrestBaseline);
    const buildingWorldRaceScore = worldRaceScore(state, civId, building.id);
    const fundableNow = recipeFundableNow(state, civId, building.id);
    const buildingFoundationalScienceScore = foundationalScienceBuildingScore(
      foundationalScienceBonus, building.id, researchValueScore, fundableNow,
    );
    // A national project or a one-off is chosen on its own worth.
    const buildingGrowthScore = directive && fundableNow && !building.nationalProject && !building.consumedOnCompletion
      ? victoryGrowthScore(directive, resolveCivilizationEra(civ.techState.completed), civOutput, {
          science: foundations.science ? researchGain : 0,
          gold: foundations.gold ? building.yields.gold - maintenanceImpact : 0,
        }, productionTurns)
      : 0;
    const buildingPathScore = directive
      ? 2 * (researchValueScore * (directive.scienceWeight - 1) + Math.max(0, building.yields.gold) * 1.5 * (directive.goldWeight - 1))
      : 0;
    const growthScore = Math.max(buildingFoundationalScienceScore, buildingGrowthScore) + buildingPathScore;
    // #1512 MR15: do not endlessly expand fuel-dependent industry into a known shortage. A funded
    // runway keeps the normal score; a shortage applies a bounded penalty so unfueled alternatives
    // remain competitive.
    const fuelPenalty = building.fuelDemand
      ? (() => {
        const runway = getFuelRunway(state, civId, building.fuelDemand.goodId);
        return runway.status === 'shortage' ? 12 : runway.status === 'delivery-uncertain' ? 5 : 0;
      })()
      : 0;
    const terms = {
      'what it yields': economyScore * 2,
      'the leader\'s taste': personalityScore,
      'the city\'s calling': citySpecializationScore,
      'spies kept out': buildingDefensiveScore,
      'aircraft kept off': buildingAirDefenseScore,
      'the strategic arsenal': buildingStrategicArsenalScore,
      'calm in the city': buildingUnrestReliefScore,
      'a race for the world': buildingWorldRaceScore,
      'growth toward its victory': growthScore,
      'the turns it takes': -productionTurns * 1.5,
      'its upkeep': -maintenanceRisk * 3,
      'fuel it would lack': -fuelPenalty,
    };
    candidates.push({
      itemId: building.id,
      kind: 'building',
      roles: [],
      plannable: true,
      fundableNow,
      productionTurns,
      maintenanceImpact,
      roleDemandScore: 0,
      economyScore,
      researchValueScore,
      personalityScore,
      emergencyDefenseScore: 0,
      citySpecializationScore,
      maintenanceRisk,
      defensiveEspionageScore: buildingDefensiveScore,
      airDefenseThreatScore: buildingAirDefenseScore,
      submarineThreatScore: 0,
      carrierCompositionScore: 0,
      strategicArsenalValueScore: buildingStrategicArsenalScore,
      unrestReliefScore: buildingUnrestReliefScore,
      worldRaceScore: buildingWorldRaceScore,
      growthScore,
      score: sumOf(terms),
      terms,
    });
  }

  if (canAvoidForfeiture) {
    let leastUsefulLoss = Infinity;
    for (const candidate of candidates) {
      const { loss } = forfeitureByItem.get(candidate.itemId)!;
      // Idle conversion yields gold or science while preserving the banked work. Prefer it to a
      // building with little marginal value that would consume most of the city's bank.
      if (candidate.kind === 'building' && candidate.score < 5 && loss > storedProgress / 2) {
        candidate.deferForIdleConversion = true;
      }
      if (!candidate.fundableNow || candidate.score <= 0 || !isUsefulProductionCandidate(candidate)) continue;
      leastUsefulLoss = Math.min(leastUsefulLoss, loss);
    }
    for (const candidate of candidates) {
      if (!candidate.fundableNow || candidate.score <= 0) continue;
      const { loss, maxPenalty } = forfeitureByItem.get(candidate.itemId)!;
      const avoidableLoss = Math.max(0, loss - leastUsefulLoss - FORFEITURE_TOLERANCE);
      candidate.avoidableForfeiture = avoidableLoss;
      // A single routine unit request starts around 190 points. Buildings already score
      // on a smaller scale and need a shallower slope to distinguish multiple cheap builds.
      const scorePerProduction = candidate.fulfilledRole ? 5 : 1;
      const wasted = Math.min(candidate.score, maxPenalty, avoidableLoss * scorePerProduction);
      candidate.terms = { ...candidate.terms, 'stored work it would waste': -wasted };
      candidate.score -= wasted;
    }
  }

  return candidates.sort((left, right) =>
    right.score - left.score || left.itemId.localeCompare(right.itemId));
}

export function generateAIProductionCandidates(
  state: GameState,
  civId: string,
  cityId: string,
  demands: readonly AIForceDemand[],
  personality: PersonalityTraits,
): AIProductionCandidate[] {
  const candidates = generateWithResidual(
    state,
    civId,
    cityId,
    residualDemands(state, civId, demands),
    personality,
  );
  // #1506 MR09: "build now" consumes the same offered/fundable surface the queue accepts. The AI does
  // not yet buy materials or plan around a waiting head — that is the procurement policy slice — so
  // proposing an item it cannot enqueue would only stall a city.
  const offered = getQueueableProductionForCity(state, cityId);
  return offered
    ? (() => {
        const allowed = new Set<string>([
          ...offered.buildings.map(building => building.id),
          ...offered.units.map(unit => unit.type),
        ]);
        return candidates.filter(candidate => allowed.has(candidate.itemId));
      })()
    : candidates;
}

export type AIIdleProductionMode = 'gold' | 'science';

/**
 * What a queue-empty city with nothing worth building should convert its output into, from this civ's own
 * facts only: gold when the treasury is strained (`high`/`critical`) or when no further research exists
 * (science would be wasted), otherwise science. Conversion is the existing `City.idleProduction` mechanism the
 * player's City Panel drives; this only chooses a mode, it never computes a yield.
 */
export function chooseAIIdleProductionMode(state: GameState, civId: string): AIIdleProductionMode {
  const civ = state.civilizations[civId];
  if (!civ) return 'gold';
  const strain = getEconomyStatusForCiv(state, civId).strainLevel;
  if (strain === 'high' || strain === 'critical') return 'gold';
  const hasResearchPath = civ.techState.currentResearch != null
    || getAvailableTechs(civ.techState).length > 0;
  return hasResearchPath ? 'science' : 'gold';
}

export interface AIReplacedWaiting {
  cityId: string;
  /** The waiting head that was removed. */
  itemId: string;
  /** Stored production deliberately lost with that head. */
  progressLost: number;
  /** The fundable replacement queued in its place, or null when the city was left on idle conversion. */
  replacement: string | null;
}

export interface AIProductionReport {
  /** Items enqueued in this pass, with the cause of each unit (#2250, #2299). */
  readonly enqueued: readonly AIEnqueuedProductionAttribution[];
  /** Cities that had no candidate at all and were put on (or kept on) idle conversion, with the mode. */
  readonly converted: Readonly<Record<string, AIIdleProductionMode>>;
  /** Cities whose best candidate the canonical enqueue refused: a generator/eligibility drift, never masked by conversion. */
  readonly enqueueRefused: readonly string[];
  /** AI waiting heads replaced because the next resource phase cannot fund their whole recipe. */
  readonly replacedWaiting: readonly AIReplacedWaiting[];
}

/**
 * The one queue-empty city pass: each city in `idle` gets its best candidate through the canonical
 * `enqueueCityProduction`, or idle conversion when it has none. Shared by the round's production pass and by the
 * refill after an AI purchase empties a queue (#1688), so both decide the same way.
 */
function fillEmptyAIQueues(
  state: GameState,
  civId: string,
  idle: readonly City[],
  residual: AIForceDemand[],
  personality: PersonalityTraits,
  trigger: AIProductionAttributionTrigger = 'empty-queue',
  baselineMemo: ProductionPassMemo = {},
): {
  state: GameState;
  enqueued: AIEnqueuedProductionAttribution[];
  converted: Record<string, AIIdleProductionMode>;
  enqueueRefused: string[];
} {
  // The comparator used to call generateWithResidual TWICE per comparison -- O(n log n)
  // full candidate generations per civ per round, each one costing a city-yield
  // projection. Precomputing is provably order-identical: the comparator already read
  // `state` (not `nextState`), and `residual` is still pristine here because it is only
  // mutated inside the enqueue loop below.
  const bestByCityId = new Map(idle.map(city => [
    city.id,
    pickCandidate(state, civId, city.id, residual, personality, baselineMemo),
  ]));
  const idleCities = [...idle].sort((left, right) => {
    const leftEmergency = residual.some(entry =>
      entry.missing > 0 && isEmergencyDemand(entry, left.id)) ? 1 : 0;
    const rightEmergency = residual.some(entry =>
      entry.missing > 0 && isEmergencyDemand(entry, right.id)) ? 1 : 0;
    if (leftEmergency !== rightEmergency) return rightEmergency - leftEmergency;
    const leftChoice = bestByCityId.get(left.id);
    const rightChoice = bestByCityId.get(right.id);
    const leftEta = leftChoice?.productionTurns ?? Number.POSITIVE_INFINITY;
    const rightEta = rightChoice?.productionTurns ?? Number.POSITIVE_INFINITY;
    return leftEta - rightEta
      || (leftChoice?.avoidableForfeiture ?? 0) - (rightChoice?.avoidableForfeiture ?? 0)
      || left.id.localeCompare(right.id);
  });
  let nextState = state;
  let idleMode: AIIdleProductionMode | undefined;
  const enqueued: AIEnqueuedProductionAttribution[] = [];
  const converted: Record<string, AIIdleProductionMode> = {};
  const enqueueRefused: string[] = [];

  const actor = state.civilizations[civId]?.isHuman
    ? ({ kind: 'automation', civId } as const)
    : ({ kind: 'ai', civId } as const);

  for (const city of idleCities) {
    const current = nextState.cities[city.id];
    if (!current || current.productionQueue.length > 0) continue;
    // #1934: until a city's queue or idle mode changes, `nextState` is the ranked state and `residual` is untouched
    // (it changes only after an enqueue, which also replaces `nextState`), so the ranking's pick is exactly what
    // scoring again would return.
    const selected = nextState === state
      ? bestByCityId.get(city.id)
      : pickCandidate(nextState, civId, city.id, residual, personality, baselineMemo);
    if (!selected) {
      idleMode ??= chooseAIIdleProductionMode(nextState, civId);
      converted[city.id] = idleMode;
      if (current.idleProduction !== idleMode) {
        const convertedResult = dispatchEngineCityProduction(nextState, {
          actor,
          cityId: city.id,
          edit: { kind: 'set-idle', mode: idleMode },
        });
        if (convertedResult.ok) {
          carryReserveContext(nextState, convertedResult.state, baselineMemo);
          nextState = convertedResult.state;
        }
      }
      continue;
    }
    // #1220, #2465: the same validated command path the player's panel uses.
    const queued = dispatchEngineCityProduction(nextState, {
      actor,
      cityId: city.id,
      edit: { kind: 'enqueue', itemId: selected.itemId },
    });
    if (!queued.ok) {
      enqueueRefused.push(city.id);
      continue;
    }
    carryReserveContext(nextState, queued.state, baselineMemo);
    nextState = queued.state;
    enqueued.push(toProductionAttribution(city.id, selected, trigger));
    countSelectedDemand(selected, residual);
  }
  return { state: nextState, enqueued, converted, enqueueRefused };
}

export interface AIPurchaseEmptiedQueue {
  readonly cityId: string;
  /** The item the purchase completed (the queue's former head). */
  readonly purchasedItemId: string;
}

/** #1688: refill queues emptied by an AI purchase in the same turn, discounting the purchased unit first. */
export function refillAIQueuesEmptiedByPurchaseWithReport(
  state: GameState,
  civId: string,
  emptied: readonly AIPurchaseEmptiedQueue[],
  demands: readonly AIForceDemand[],
  personality: PersonalityTraits,
): { state: GameState; enqueued: readonly AIEnqueuedProductionAttribution[] } {
  if (emptied.length === 0 || !state.civilizations[civId]) return { state, enqueued: [] };
  const idle = emptied
    .map(entry => state.cities[entry.cityId])
    .filter((city): city is City => city != null && city.owner === civId && city.productionQueue.length === 0);
  if (idle.length === 0) return { state, enqueued: [] };
  const residual = residualDemands(state, civId, demands);
  for (const { cityId, purchasedItemId } of emptied) {
    if (!Object.prototype.hasOwnProperty.call(UNIT_DEFINITIONS, purchasedItemId)) continue;
    const unitType = purchasedItemId as UnitType;
    const matching = matchingDemand(cityId, unitType, getAIStrategicRoles(unitType), residual, true);
    if (matching) matching.missing -= 1;
  }
  const filled = fillEmptyAIQueues(state, civId, idle, residual, personality, 'purchase-refill');
  return { state: filled.state, enqueued: filled.enqueued };
}

const isSoldierItem = (itemId: string | undefined): boolean =>
  itemId !== undefined && Object.hasOwn(UNIT_DEFINITIONS, itemId) && isLandSoldierType(itemId as UnitType);

/** A defender that takes longer than this to train comes too late to be worth the work it would push aside. */
const URGENT_DEFENDER_MAX_TURNS = 15;

/**
 * #2309: a city in danger with nobody in it trains a defender before whatever it was building. A city's queue was left
 * alone while anything stood in it, so a library went up while the enemy walked in. The work under way is lost with its
 * place, so a head the city finishes this turn is let through first.
 */
function promoteUrgentDefenders(
  state: GameState,
  civId: string,
  residual: AIForceDemand[],
  personality: PersonalityTraits,
  memo: ProductionPassMemo,
): { state: GameState; enqueued: AIEnqueuedProductionAttribution[] } {
  let nextState = state;
  const enqueued: AIEnqueuedProductionAttribution[] = [];
  for (const { id: cityId } of getOwnedCities(state, civId)) {
    const city = requireIndex(nextState.cities, cityId);
    if (city.productionQueue.length === 0 || isSoldierItem(city.productionQueue[0])) continue;
    if (!residual.some(entry => entry.missing > 0 && isEmergencyDemand(entry, cityId))) continue;
    if (!isCityUnheld(nextState, city) || completesFromOwnProduction(nextState, civId, cityId)) continue;
    const defender = generateWithResidual(nextState, civId, cityId, residual, personality, memo)
      .find(candidate => candidate.fundableNow && candidate.emergencyDefenseScore > 0
        && candidate.productionTurns <= URGENT_DEFENDER_MAX_TURNS && isSoldierItem(candidate.itemId));
    if (!defender) continue;
    const actor = { kind: 'ai', civId } as const;
    let waiting = city.productionQueue.indexOf(defender.itemId);
    let queued = nextState;
    if (waiting < 0) {
      const appended = dispatchEngineCityProduction(nextState, {
        actor,
        cityId,
        edit: { kind: 'enqueue', itemId: defender.itemId },
      });
      if (!appended.ok) continue;
      queued = appended.state;
      waiting = requireIndex(queued.cities, cityId).productionQueue.length - 1;
    }
    const revision = requireIndex(queued.cities, cityId).productionMaterials?.queueRevision ?? 0;
    const moved = dispatchEngineCityProduction(queued, {
      actor,
      cityId,
      edit: { kind: 'reorder', fromIndex: waiting, toIndex: 0, expectedQueueRevision: revision },
    });
    if (!moved.ok) continue;
    nextState = moved.state;
    enqueued.push(toProductionAttribution(cityId, defender, 'urgent-defense'));
    countSelectedDemand(defender, residual);
  }
  return { state: nextState, enqueued };
}

/**
 * Orders every city's production, and says what it decided for cities it did not enqueue. A city with a candidate is queued
 * exactly as before; a city with NO candidate converts its output via `idleProduction` instead of wasting it
 * (an existing mode is dormant while a queue is active, since `processCity` only credits it on an empty queue).
 */
export function applyAIProductionWithReport(
  state: GameState,
  civId: string,
  demands: readonly AIForceDemand[],
  personality: PersonalityTraits,
): { state: GameState; report: AIProductionReport } {
  const civ = state.civilizations[civId];
  if (!civ) return { state, report: { enqueued: [], converted: {}, enqueueRefused: [], replacedWaiting: [] } };
  const residual = residualDemands(state, civId, demands);
  const memo: ProductionPassMemo = {};
  // Before the empty queues are filled, so the city in danger gets the defender the demand asks for.
  const promoted = civ.isHuman ? { state, enqueued: [] } : promoteUrgentDefenders(state, civId, residual, personality, memo);
  const idle = getOwnedCities(promoted.state, civId)
    .filter(city => city.productionQueue.length === 0);
  const filled = fillEmptyAIQueues(promoted.state, civId, idle, residual, personality, 'empty-queue', memo);
  let nextState = filled.state;
  const enqueued: AIEnqueuedProductionAttribution[] = [...promoted.enqueued, ...filled.enqueued];
  const converted: Record<string, AIIdleProductionMode> = filled.converted;
  const enqueueRefused: string[] = filled.enqueueRefused;
  const replacedWaiting: AIReplacedWaiting[] = [];

  // #1506 MR09 task 10: an AI city already waiting on materials is reconsidered every round. Keep
  // invested work only when a pure next-resource-phase projection funds the whole recipe; otherwise
  // replace it through the canonical queue commands (preserving the tail) or convert to idle. Human
  // queues are never touched, and no timer or extra persisted AI state is added.
  if (!civ.isHuman) {
    const waitingCityIds = getOwnedCities(nextState, civId)
      .filter(city => city.productionQueue.length > 0 && !getCityMaterialProjection(nextState, city.id).funded)
      .map(city => city.id)
      .sort();
    for (const cityId of waitingCityIds) {
      const current = nextState.cities[cityId];
      if (!current || current.productionQueue.length === 0) continue;
      if (getCityMaterialProjection(nextState, cityId).funded) continue;
      if (projectedWaitingHeadFundable(nextState, civId, cityId)) continue;

      const candidates = generateWithResidual(nextState, civId, cityId, residual, personality, memo);
      const replacement = candidates.find(candidate => candidate.fundableNow && isUsefulProductionCandidate(candidate));
      const waitingItem = requireIndex(current.productionQueue, 0);
      const progressLost = current.productionProgress;
      const aiActor = { kind: 'ai', civId } as const;
      const removed = dispatchEngineCityProduction(nextState, {
        actor: aiActor,
        cityId,
        edit: {
          kind: 'invalidate',
          index: 0,
          expectedQueueRevision: current.productionMaterials?.queueRevision ?? 0,
        },
      });
      if (!removed.ok) continue;
      nextState = removed.state;

      let replacementId: string | null = null;
      if (replacement) {
        const appended = dispatchEngineCityProduction(nextState, {
          actor: aiActor,
          cityId,
          edit: { kind: 'enqueue', itemId: replacement.itemId },
        });
        if (appended.ok) {
          nextState = appended.state;
          const refreshed = requireIndex(nextState.cities, cityId);
          if (refreshed.productionQueue[0] !== replacement.itemId && refreshed.productionQueue.length > 1) {
            const moved = dispatchEngineCityProduction(nextState, {
              actor: aiActor,
              cityId,
              edit: {
                kind: 'reorder',
                fromIndex: refreshed.productionQueue.length - 1,
                toIndex: 0,
                expectedQueueRevision: refreshed.productionMaterials?.queueRevision ?? 0,
              },
            });
            if (moved.ok) nextState = moved.state;
          }
          if (requireIndex(nextState.cities, cityId).productionQueue[0] === replacement.itemId) {
            replacementId = replacement.itemId;
            enqueued.push(toProductionAttribution(cityId, replacement, 'waiting-replacement'));
            countSelectedDemand(replacement, residual);
          }
        }
      }

      if (!replacementId && requireIndex(nextState.cities, cityId).productionQueue.length === 0) {
        const mode = chooseAIIdleProductionMode(nextState, civId);
        converted[cityId] = mode;
        if (requireIndex(nextState.cities, cityId).idleProduction !== mode) {
          const idleRes = dispatchEngineCityProduction(nextState, {
            actor: aiActor,
            cityId,
            edit: { kind: 'set-idle', mode },
          });
          if (idleRes.ok) nextState = idleRes.state;
        }
      }

      replacedWaiting.push({ cityId, itemId: waitingItem, progressLost, replacement: replacementId });
    }
  }

  return { state: nextState, report: { enqueued, converted, enqueueRefused, replacedWaiting } };
}

/**
 * Puts an AI civ that burns fuel on the 'conserve' policy. Conserve hands scarce fuel first to the buildings
 * that lose the most production without it; 'balanced' hands it out by city name. With fuel to spare the two
 * are identical, so conserve is never worse, but the AI never chose it and fuelled its buildings in
 * alphabetical order through every shortage. A human civilization's choice is never changed.
 */
export function applyAIFuelConservation(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isHuman || getFuelConservationPolicy(state, civId) === 'conserve') return state;
  const burnsFuel = civ.cities.some(cityId => {
    const city = state.cities[cityId];
    return city?.owner === civId && getCityFuelDemands(city).length > 0;
  });
  return burnsFuel ? setFuelConservationPolicy(state, civId, 'conserve') : state;
}
