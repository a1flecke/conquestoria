import type { City, GameState } from '@/core/types';
import type { TradeGoodId } from '@/core/types/commerce';
import { getMajorCiv, getOwnedCities } from '@/domain/civs';
import { getBuildingFuelDemand } from './building-fuel.catalog';
import { getCivMaterialLedger } from './civ-reserves.queries';
import { getFreeQuantity, getIncomingQuantity } from './reserve-ledger.queries';

export type FuelConservationPolicy = 'balanced' | 'conserve';

export interface CityFuelDemand {
  cityId: string;
  buildingId: string;
  goodId: TradeGoodId;
  units: number;
  /** Production lost when this building is unfueled, used by conservation ordering. */
  lostProduction: number;
}

export function getCityFuelDemands(city: City): CityFuelDemand[] {
  return (city.buildings).flatMap(buildingId => {
    const demand = getBuildingFuelDemand(buildingId);
    if (!demand) return [];
    const powered = demand.poweredYields.production;
    const fallback = demand.fallbackYields.production ?? 0;
    return [{
      cityId: city.id,
      buildingId,
      goodId: demand.goodId,
      units: Math.max(0, Math.floor(demand.unitsPerRound)),
      lostProduction: Math.max(0, powered - fallback),
    }];
  });
}

export function getFuelCities(state: GameState, civId: string): readonly City[] {
  const civ = getMajorCiv(state.civilizations, civId);
  return civ && !civ.isEliminated ? getOwnedCities(state, civId) : [];
}

/** Scheduled per-round demand by good for one civilization, regardless of current stock. */
export function getCivFuelDemandByGood(
  state: GameState,
  civId: string,
): Record<TradeGoodId, number> {
  const demand: Record<TradeGoodId, number> = {};
  for (const city of getFuelCities(state, civId)) {
    for (const entry of getCityFuelDemands(city)) {
      demand[entry.goodId] = (demand[entry.goodId] ?? 0) + entry.units;
    }
  }
  return demand;
}

export function getFuelConservationPolicy(
  state: GameState,
  civId: string,
): FuelConservationPolicy {
  return state.fuelConservationByCiv?.[civId] ?? 'balanced';
}

export interface FuelRunway {
  goodId: TradeGoodId;
  demandPerRound: number;
  free: number;
  incoming: number;
  runwayRounds: number | null;
  status: 'no-demand' | 'funded' | 'shortage' | 'delivery-uncertain';
}

/** Runway based on the real scheduled demand, not a historical average. */
export function getFuelRunway(
  state: GameState,
  civId: string,
  goodId: TradeGoodId,
): FuelRunway {
  const demandPerRound = getCivFuelDemandByGood(state, civId)[goodId] ?? 0;
  const ledger = getCivMaterialLedger(state, civId);
  const free = getFreeQuantity(ledger, goodId);
  const incoming = getIncomingQuantity(ledger, goodId);
  if (demandPerRound <= 0) {
    return { goodId, demandPerRound, free, incoming, runwayRounds: null, status: 'no-demand' };
  }
  const runwayRounds = Math.floor(free / demandPerRound);
  if (free <= 0) {
    return {
      goodId, demandPerRound, free, incoming, runwayRounds: 0,
      status: incoming > 0 ? 'delivery-uncertain' : 'shortage',
    };
  }
  return {
    goodId, demandPerRound, free, incoming, runwayRounds,
    status: runwayRounds > 0 ? 'funded' : 'shortage',
  };
}

export function getCityFuelStatus(
  _state: GameState,
  city: City,
): { buildingId: string; goodId: TradeGoodId; powered: boolean }[] {
  const fallback = new Set(city.fuelFallbackBuildingIds ?? []);
  return getCityFuelDemands(city).map(demand => ({
    buildingId: demand.buildingId,
    goodId: demand.goodId,
    powered: !fallback.has(demand.buildingId),
  }));
}
