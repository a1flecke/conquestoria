import { getGrandContestCivBonus, type GrandContestCivBonus } from '@/systems/grand-contest-prizes';
import type { GameState, City } from '@/core/types';
import { EventBus } from '@/core/event-bus';
import { completeBuildingProduction } from '@/systems/building-production-completion';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { processCity } from '@/systems/city-system';
import { canCompleteAirUnitProduction } from '@/systems/air-operations-system';
import { applyCityMaturity } from '@/systems/city-maturity-system';
import { assignCityFocus, normalizeWorkedTilesForCity } from '@/systems/city-work-system';
import { calculateCityYields } from '@/systems/resource-system';
import { getNetworkCityYieldBonus } from '@/systems/network-infrastructure-plans';
import {
  getEmpireTechPercents,
  getEmpireFlatTechYields,
  getLowestCityScienceBonus,
} from '@/systems/tech-yield-system';
import {
  getNationalProjectCivYieldBonus,
} from '@/systems/national-project-system';
import { buildProductionCostContext } from '@/systems/production-cost-context';
import { getUnrestYieldMultiplier, isCityProductionLocked } from '@/systems/faction-unrest-model';
import { getOccupiedCityYieldMultiplier } from '@/systems/city-occupation-system';
import { getCrisisYieldMultiplier } from '@/systems/crisis-system';
import { getLegendaryWonderCityYieldBonus } from '@/systems/legendary-wonder-system';
import { isLegendaryQueueItem } from '@/systems/legendary-wonder-production';
import {
  getLegacyCityGrowthMultiplier,
  getLegacyTradeCityProductionMultiplier,
  getLegacyWonderProductionMultiplier,
} from '@/systems/legacy-victory-rewards';
import { announceUnitProduction, completeUnitProduction } from '@/systems/unit-production-completion';
import { beginCityMaterialOccurrence, consumeCityMaterialCommitment, getCityMaterialProjection, syncCityMaterialCommitment } from '@/systems/city-production-materials';
import type { CivTurn, CivIncome } from './types';

interface CityYieldContext {
  readonly npCivBonuses: ReturnType<typeof getNationalProjectCivYieldBonus>;
  /** #1693: Grand Contest prizes; food and production apply to every city, like a national project's. */
  readonly contestBonus: GrandContestCivBonus;
  readonly empireTechPercents: ReturnType<typeof getEmpireTechPercents>;
  readonly empireFlatTechYields: ReturnType<typeof getEmpireFlatTechYields>;
  readonly empireFlatTargetCityId: string | undefined;
  readonly networkGovernanceBonus: number;
  readonly lowestScienceCityId: string | undefined;
}

/**
 * The civ-wide inputs every city's yields share this turn, derived once before the city loop.
 */
function createCityYieldContext(state: GameState, turn: CivTurn): CityYieldContext {
  const { civId, civ, civDef } = turn;

  const npCivBonuses = getNationalProjectCivYieldBonus(state, civId);
  const contestBonus = getGrandContestCivBonus(state, civId);
  const empireTechPercents = getEmpireTechPercents(civ.techState.completed);

  // MR6 "empire-wide" texts without a per-city/all-cities qualifier resolve to a single flat
  // civ-total bonus. Gold/science have real civ-wide pools (totalGold/totalScience below);
  // food/production don't, so they're credited once to a single deterministic city — the
  // civ's cities sorted by id, first entry — rather than fabricating a new civ-wide stockpile.
  const empireFlatTechYields = getEmpireFlatTechYields(civ.techState.completed);
  const empireFlatTargetCityId = civ.cities.length > 0 ? [...civ.cities].sort()[0] : undefined;

  // network-governance: lowest-science city determined from this turn's un-reassigned base
  // yields, before empire percents — deterministic tiebreak by sorted city id.
  const networkGovernanceBonus = getLowestCityScienceBonus(civ.techState.completed);
  let lowestScienceCityId: string | undefined;
  if (networkGovernanceBonus > 0) {
    let lowestScience = Infinity;
    for (const cid of [...civ.cities].sort()) {
      const candidateCity = state.cities[cid];
      if (!candidateCity) continue;
      const candidateScience = calculateCityYields(candidateCity, state.map, civDef?.bonusEffect, civ.techState.completed, {}, state.turn).science;
      if (candidateScience < lowestScience) {
        lowestScience = candidateScience;
        lowestScienceCityId = cid;
      }
    }
  }
  return {
    npCivBonuses,
    contestBonus,
    empireTechPercents,
    empireFlatTechYields,
    empireFlatTargetCityId,
    networkGovernanceBonus,
    lowestScienceCityId,
  };
}

/**
 * One city's final yields for the turn: base yields, wonder, network and resource bonuses, unrest and crisis
 * multipliers, and the empire-wide technology percents.
 */
function calculateCityTurnYields(state: GameState, turn: CivTurn, cityId: string, city: City, ctx: CityYieldContext): { food: number; production: number; gold: number; science: number } {
  const { civId, civ, civDef } = turn;
  const {
    npCivBonuses,
    contestBonus,
    empireTechPercents,
    empireFlatTechYields,
    empireFlatTargetCityId,
    networkGovernanceBonus,
    lowestScienceCityId,
  } = ctx;

    const activeRouteCount = (state.marketplace?.tradeRoutes ?? [])
      .filter(route => route.fromCityId === cityId || route.toCityId === cityId).length;
    const hostsCompletedLegendaryWonder = Object.values(state.completedLegendaryWonders ?? {})
      .some(w => w.cityId === cityId);
    const baseYields = calculateCityYields(city, state.map, civDef?.bonusEffect, civ.techState.completed, { activeRouteCount, hostsCompletedLegendaryWonder }, state.turn);
    const networkCityBonus = getNetworkCityYieldBonus(state, cityId, baseYields);
    const wonderCityBonuses = getLegendaryWonderCityYieldBonus(state, civId, cityId);
    const baseYieldMultiplier = Math.min(getUnrestYieldMultiplier(city), getOccupiedCityYieldMultiplier(city));
    const crisisMultiplier = getCrisisYieldMultiplier(state, cityId);
    const unrestMultiplier = {
      food: baseYieldMultiplier * crisisMultiplier.food,
      production: baseYieldMultiplier * crisisMultiplier.production,
      gold: baseYieldMultiplier * crisisMultiplier.gold,
      science: baseYieldMultiplier * crisisMultiplier.science,
    };
    const empireFlatFoodForCity = cityId === empireFlatTargetCityId ? empireFlatTechYields.food : 0;
    const empireFlatProductionForCity = cityId === empireFlatTargetCityId ? empireFlatTechYields.production : 0;
    const networkGovernanceScienceForCity = cityId === lowestScienceCityId ? networkGovernanceBonus : 0;
    // Catastrophe-crisis recovery reward: +1 food +1 production while active, transient by design.
    const resilienceBonus = (city.resilienceBonusUntilTurn ?? 0) > state.turn ? 1 : 0;
    const legacyGrowthMult = getLegacyCityGrowthMultiplier(state, civId, city);
    const legacyTradeProdMult = getLegacyTradeCityProductionMultiplier(state, civId, cityId);
    const activeQueueItem = city.productionQueue[0];
    const legacyWonderProdMult = activeQueueItem && isLegendaryQueueItem(activeQueueItem)
      ? getLegacyWonderProductionMultiplier(state, civId)
      : 1;
    const yields = {
      food:       Math.floor((baseYields.food       + (wonderCityBonuses.food       ?? 0) + (npCivBonuses.food       ?? 0) + contestBonus.food + empireFlatFoodForCity + resilienceBonus) * unrestMultiplier.food * legacyGrowthMult),
      production: Math.floor((baseYields.production + networkCityBonus.production + (wonderCityBonuses.production ?? 0) + (npCivBonuses.production ?? 0) + contestBonus.production + empireFlatProductionForCity + resilienceBonus) * unrestMultiplier.production * (1 + (empireTechPercents.production ?? 0) / 100) * legacyTradeProdMult * legacyWonderProdMult),
      gold:       Math.floor((baseYields.gold       + (wonderCityBonuses.gold       ?? 0))       * unrestMultiplier.gold * (1 + (empireTechPercents.gold ?? 0) / 100)),
      science:    Math.floor((baseYields.science    + networkCityBonus.science + (wonderCityBonuses.science    ?? 0) + networkGovernanceScienceForCity) * unrestMultiplier.science * (1 + (empireTechPercents.science ?? 0) / 100)),
    };
  return yields;
}

/**
 * Applies one city's `processCity` result: maturity, market disruption, growth, completed buildings and national
 * projects, dropped queue items, and a completed unit.
 */
function applyCityTurnResult(state: GameState, turn: CivTurn, cityId: string, result: ReturnType<typeof processCity>, income: CivIncome, bus: EventBus): GameState {
  let newState = state;
  const { civId, civ } = turn;

    const maturityResult = applyCityMaturity(result.city, civ.techState.completed);
    newState.cities[cityId] = maturityResult.city;

    // cyberMarketDisruption tick: 1 gold penalty per turn remaining, then expire
    {
      const disruptedCity = newState.cities[cityId];
      if (disruptedCity?.cyberMarketDisruption && disruptedCity.cyberMarketDisruption.turnsRemaining > 0) {
        income.totalGold = Math.max(0, income.totalGold - 1);
        const remaining = disruptedCity.cyberMarketDisruption.turnsRemaining - 1;
        newState.cities[cityId] = {
          ...disruptedCity,
          cyberMarketDisruption: remaining > 0 ? { turnsRemaining: remaining } : undefined,
        };
      }
    }
    if (maturityResult.changed && maturityResult.previous !== maturityResult.current) {
      bus.emit('city:maturity-upgraded', {
        cityId,
        previous: maturityResult.previous,
        current: maturityResult.current,
      });
    }

    if (result.grew) {
      const grownCity = newState.cities[cityId];
      const focusResult = grownCity.focus === 'custom'
        ? normalizeWorkedTilesForCity(newState, cityId)
        : assignCityFocus(newState, cityId, grownCity.focus);
      newState = focusResult.state;
      bus.emit('city:grew', { cityId, newPopulation: newState.cities[cityId].population });
    }
    if (result.completedBuilding) {
      // #1704: one completion for the turn path and the rush-buy (`building-production-completion.ts`).
      newState = completeBuildingProduction(newState, { civId, cityId, buildingId: result.completedBuilding }, bus);
    }
    for (const item of result.droppedProductionItems) {
      bus.emit('city:production-item-dropped', {
        cityId,
        itemId: item.itemId,
        itemKind: item.itemKind,
        reason: item.reason,
      });
    }
    if (result.completedUnit) {
      // #1202: one completion for the turn path and the rush-buy (`unit-production-completion.ts`).
      const completion = completeUnitProduction(newState, { civId, cityId, unitType: result.completedUnit });
      if (!completion.ok) {
        throw new Error(`Production of ${result.completedUnit} completed without a legal place for it: ${completion.reason}`);
      }
      newState = completion.state;
      announceUnitProduction(bus, cityId, civId, completion);
    }
  return newState;
}

/**
 * Every city of the civ produces: yields are calculated and `processCity` advances food, growth and production, then
 * the result is applied. Returns the state and the gold and science the later steps build on.
 */
export function runCityProduction(
  state: GameState,
  turn: CivTurn,
  bus: EventBus,
): { state: GameState; income: CivIncome } {
  let newState = state;
  const { civId, civ } = turn;
  const ctx = createCityYieldContext(newState, turn);
  const income: CivIncome = {
    totalGold: 0,
    authoritativeCityScience: {},
    baseGoldByCityId: {},
    empireFlatTechYields: ctx.empireFlatTechYields,
  };

  for (const cityId of civ.cities) {
    let city = newState.cities[cityId];
    if (!city) continue;

    const preYieldWorkResult = city.focus === 'custom'
      ? normalizeWorkedTilesForCity(newState, cityId)
      : assignCityFocus(newState, cityId, city.focus);
    newState = preYieldWorkResult.state;
    city = newState.cities[cityId];
    if (!city) continue;

    const yields = calculateCityTurnYields(newState, turn, cityId, city, ctx);
    income.totalGold += yields.gold;
    income.baseGoldByCityId[cityId] = yields.gold;
    const effectiveProduction = isCityProductionLocked(city) ? 0 : yields.production;
    const npKeysForCiv = new Set(
      Object.keys(newState.builtNationalProjects ?? {}).filter(k => k.startsWith(`${civId}:`))
    );
    const materialReadiness = getCityMaterialProjection(newState, cityId);
    const result = processCity(
      city,
      newState.map,
      yields.food,
      effectiveProduction,
      buildProductionCostContext(newState, civId, cityId),
      civ.civType,
      npKeysForCiv,
      type => {
        if (!UNIT_DEFINITIONS[type].airOperation) return null;
        return canCompleteAirUnitProduction(newState, cityId, type).ok ? null : 'air-base-unavailable';
      },
      materialReadiness.funded,
    );
    bus.emit('city:production-disposition', {
      civId,
      cityId,
      ...result.production,
      suppressedByLock: yields.production - effectiveProduction,
    });
    income.totalGold += result.idleGoldBonus + result.forfeitGoldBonus;
    income.authoritativeCityScience[cityId] = yields.science + result.idleScienceBonus;

    const project = newState.freightProject;
    if (project?.firstFueledRound === newState.turn && project.ownerId === civId && project.homeCityId === cityId
      && result.production.appliedToBuild > 0) {
      const itemId = result.completedBuilding ?? result.completedUnit ?? result.city.productionQueue[0];
      if (itemId) {
        newState = {
          ...newState,
          freightProject: { ...project, firstFueledBuild: { itemId, applied: result.production.appliedToBuild } },
        };
      }
    }

    const completed = Boolean(result.completedBuilding || result.completedUnit);
    // #1506 MR09 task 5: spend the held recipe on the candidate state BEFORE the completed item and
    // its events are finalized. A waiting item never completes, so this debit only runs for funded work.
    if (completed) {
      newState = consumeCityMaterialCommitment(newState, cityId);
    }
    newState = applyCityTurnResult(newState, turn, cityId, result, income, bus);

    // A completed head is a real occurrence transition — fund the promoted head. Any other head change
    // (round normalization) is repaired idempotently without churning the occurrence.
    newState = completed
      ? beginCityMaterialOccurrence(newState, cityId)
      : syncCityMaterialCommitment(newState, cityId);
  }
  return { state: newState, income };
}
