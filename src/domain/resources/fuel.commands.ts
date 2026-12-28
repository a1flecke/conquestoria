// #1512 MR15: selected industrial fuel demand, one allocation before city yields.
//
// Fuel is a stored material spent once per completed round. Allocation is stable and
// civilization-wide: three cities cannot spend the same last unit. A building without fuel falls
// back to its declared output and is never destroyed. The conservation posture changes the priority
// order without changing the amount of fuel a building needs.
import type { City, GameState } from '@/core/types';
import { getCivilizationLiveness, withCity } from '@/domain/civs';
import { compareIds } from '@/kernel/compare';
import { getCivMaterialLedger } from './civ-reserves.queries';
import {
  type FuelConservationPolicy,
  getCityFuelDemands,
  getCivFuelDemandByGood,
  getFuelCities,
  getFuelConservationPolicy,
} from './fuel.queries';
import { consumeStock, creditImportedStock } from './reserve-ledger.commands';
import { getFreeQuantity } from './reserve-ledger.queries';
import { findTradeGood } from './trade-goods.catalog';

export const FUEL_STARTUP_ALLOWANCE = 10;

export function setFuelConservationPolicy(
  state: GameState,
  civId: string,
  policy: FuelConservationPolicy,
): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return state;
  return {
    ...state,
    fuelConservationByCiv: { ...(state.fuelConservationByCiv ?? {}), [civId]: policy },
  };
}

function withCityFallback(state: GameState, city: City, fallback: readonly string[]): GameState {
  const current = city.fuelFallbackBuildingIds ?? [];
  if (current.length === fallback.length && current.every((id, index) => id === fallback[index])) {
    return state;
  }
  return withCity(state, {
        ...city,
        ...(fallback.length > 0
          ? { fuelFallbackBuildingIds: [...fallback] }
          : { fuelFallbackBuildingIds: undefined }),
      });
}

/**
 * Allocate every living civilization's fuel once, before city production. The order is stable:
 * balanced uses city id then building id; conserve puts the largest lost production first. Only
 * free stored stock is spent, and each unit is consumed exactly once.
 */
export function allocateFuelForRound(state: GameState): GameState {
  let next = state;
  const civIds = Object.keys(state.civilizations).sort();

  for (const civId of civIds) {
    const cities = getFuelCities(state, civId);
    if (cities.length === 0) continue;
    const originalLedger = getCivMaterialLedger(next, civId);
    let ledger = originalLedger;
    const demands = [...cities]
      .sort((left, right) => compareIds(left.id, right.id))
      .flatMap(getCityFuelDemands);
    const policy = getFuelConservationPolicy(next, civId);
    demands.sort((left, right) => {
      if (policy === 'conserve' && left.lostProduction !== right.lostProduction) {
        return right.lostProduction - left.lostProduction;
      }
      return left.cityId.localeCompare(right.cityId) || left.buildingId.localeCompare(right.buildingId);
    });

    const fallbackByCity = new Map<string, string[]>();
    for (const demand of demands) {
      if (demand.units <= 0) continue;
      if (getFreeQuantity(ledger, demand.goodId) >= demand.units) {
        const spent = consumeStock(ledger, demand.goodId, demand.units);
        if (spent.ok) {
          ledger = spent.ledger;
          const project = next.freightProject;
          if (project?.firstDelivery && project.firstDelivery.round < next.turn
            && project.firstFueledRound === undefined && spent.consumed && spent.consumed.imported > 0
            && project.ownerId === civId && project.homeCityId === demand.cityId
            && project.buildingId === demand.buildingId && project.goodId === demand.goodId) {
            next = { ...next, freightProject: { ...project, firstFueledRound: next.turn } };
          }
          continue;
        }
      }
      const fallback = fallbackByCity.get(demand.cityId) ?? [];
      fallback.push(demand.buildingId);
      fallbackByCity.set(demand.cityId, fallback);
    }

    if (ledger !== originalLedger) {
      next = {
        ...next,
        materialReservesByCiv: { ...(next.materialReservesByCiv ?? {}), [civId]: ledger },
      };
    }
    for (const city of cities) {
      next = withCityFallback(next, city, fallbackByCity.get(city.id) ?? []);
    }
  }
  return next;
}

/** One-time migration operating allowance for existing fuel-dependent structures. */
export function ensureFuelStartupAllowance(state: GameState): GameState {
  let next = state;
  for (const civId of Object.keys(state.civilizations).sort()) {
    if (next.fuelStartupGrantedByCiv?.[civId]) continue;
    // Never create a ledger or marker for an eliminated civ: elimination must remain complete.
    if (!getCivilizationLiveness(next, civId).living) continue;
    const demand = getCivFuelDemandByGood(next, civId);
    let ledger = getCivMaterialLedger(next, civId);
    for (const goodId of Object.keys(demand)) {
      if (!findTradeGood(goodId)) continue;
      if (getFreeQuantity(ledger, goodId) > 0) continue;
      const credited = creditImportedStock(ledger, goodId, FUEL_STARTUP_ALLOWANCE);
      if (credited.ok) ledger = credited.ledger;
    }
    next = {
      ...next,
      materialReservesByCiv: { ...(next.materialReservesByCiv ?? {}), [civId]: ledger },
      fuelStartupGrantedByCiv: { ...(next.fuelStartupGrantedByCiv ?? {}), [civId]: true },
    };
  }
  return next;
}
