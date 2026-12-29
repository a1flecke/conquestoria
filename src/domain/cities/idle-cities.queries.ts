import type { GameState } from '@/core/types';
import { getCapitalCityId } from '@/domain/civs';
import {
  evaluateMaterialFunding,
  getMaterialRecipe,
  resolveBuildingPacingBand,
  resolveUnitPacingBand,
} from '@/domain/production';
import { resolveCivilizationEra } from '@/domain/research';
import { getCivAvailableResources, getCivMaterialLedger } from '@/domain/resources';
import { getArsenalStatus } from '@/domain/superweapons';
import { getAvailableBuildings, getTrainableUnitsForCiv } from './availability.queries';
import { estimateCityBuildOutput } from './city-output.queries';
import { buildProductionCostContext, getContextualProductionCost } from './city-production-cost.queries';
import { getReservedNationalProjectKeys } from './national-projects.queries';
import { getQueueableProductionForCity } from './queueable-production.queries';

export function getIdleCityIds(state: GameState, civId: string): string[] {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) {
    return [];
  }

  const completedTechs = civ.techState.completed;
  const civEra = resolveCivilizationEra(completedTechs);
  const reservedNationalProjects = getReservedNationalProjectKeys(state, civId);
  const availableResources = getCivAvailableResources(state, civId);
  const arsenalStatus = getArsenalStatus(state, civId);
  return Object.values(state.cities)
    .filter(city => city.owner === civId)
    .filter(city => city.productionQueue.length === 0)
    .filter(city => !city.idleProduction)
    .filter(city => {
      const buildableBuildings = getAvailableBuildings(
        city,
        completedTechs,
        state.map,
        availableResources,
        civEra,
        reservedNationalProjects,
        civId,
        arsenalStatus,
        getCapitalCityId(state, civId),
      ).length > 0;
      const buildableUnits = getTrainableUnitsForCiv(completedTechs, civ.civType, availableResources).length > 0;
      return buildableBuildings || buildableUnits;
    })
    .map(city => city.id);
}

export function getRecommendedIdleCityChoice(
  state: GameState,
  civId: string,
  cityId: string,
): { itemId: string; label: string; cost: number; turns: number; fundableNow: boolean } | null {
  const civ = state.civilizations[civId];
  const city = state.cities[cityId];
  if (!civ || !city) {
    return null;
  }

  const ledger = getCivMaterialLedger(state, civId);
  const fundableNow = (itemId: string): boolean => {
    const lookup = getMaterialRecipe(itemId);
    if (!lookup.known) return false;
    if (lookup.recipe.rows.length === 0) return true;
    return evaluateMaterialFunding(ledger, lookup.recipe).funded;
  };

  // #1220: the recommendation draws from the very list `enqueueCityProduction` validates against, so it can
  // never recommend something (a coastal unit for an inland city, an unreachable missionary) the queue refuses.
  const queueable = getQueueableProductionForCity(state, cityId) ?? { buildings: [], units: [] };
  const productionCostContext = buildProductionCostContext(state, civId, cityId);
  const productionPerTurn = Math.max(1, estimateCityBuildOutput(state, cityId));
  const carried = city.productionQueue.length === 0 ? city.productionProgress : 0;
  const turnsToBuild = (cost: number) => Math.max(1, Math.ceil((cost - carried) / productionPerTurn));
  const candidates = [
    ...queueable.buildings.map(building => {
      const cost = getContextualProductionCost(building.id, productionCostContext);
      return {
        itemId: building.id,
        label: building.name,
        cost,
        turns: turnsToBuild(cost),
        priority: resolveBuildingPacingBand(building) === 'starter' ? 0 : 1,
        fundableNow: fundableNow(building.id),
      };
    }),
    ...queueable.units
      .map(unit => {
        const cost = getContextualProductionCost(unit.type, productionCostContext);
        return {
          itemId: unit.type,
          label: unit.name,
          cost,
          turns: turnsToBuild(cost),
          priority: resolveUnitPacingBand(unit) === 'starter' ? 0 : 1,
          fundableNow: fundableNow(unit.type),
        };
      }),
  ];

  // #1506 MR09 task 10: a fundable item is an immediate solution; an unfundable one is only ever
  // offered as an explicit "plan and wait" so an idle-production warning never promises a build the
  // city cannot pay for.
  // Prefer something the civilization does not have yet (#1692): sorting by time alone offered the
  // cheapest unit again the moment the first one was built, indefinitely.
  const ownedByType = new Map<string, number>();
  for (const unitId of civ.units) {
    const type = state.units[unitId]?.type;
    if (type) ownedByType.set(type, (ownedByType.get(type) ?? 0) + 1);
  }
  const owned = (itemId: string): number => ownedByType.get(itemId) ?? 0;

  const best = candidates
    .sort((left, right) =>
      Number(right.fundableNow) - Number(left.fundableNow)
      || owned(left.itemId) - owned(right.itemId)
      || left.turns - right.turns
      || left.cost - right.cost
      || left.priority - right.priority
      || left.itemId.localeCompare(right.itemId))[0];

  if (!best) {
    return null;
  }

  return {
    itemId: best.itemId,
    label: best.fundableNow ? best.label : `${best.label} (plan and wait)`,
    cost: best.cost,
    turns: best.turns,
    fundableNow: best.fundableNow,
  };
}
