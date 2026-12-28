import type { FuelDemand } from '@/core/types/commerce';
import { resourceGoodId } from './trade-goods.catalog';

/** What a building burns each round, and its output with and without fuel. */
export type BuildingFuelDemand = FuelDemand & { poweredYields: { production: number } };

/** The fuel each building needs, by building id. The building catalog repeats the entry as its `fuelDemand`. */
export const BUILDING_FUEL_DEMANDS = {
  factory: {
    goodId: resourceGoodId('coal'),
    unitsPerRound: 1,
    poweredYields: { production: 3, science: 1 },
    fallbackYields: { production: 1, science: 0 },
  },
  oil_refinery: {
    goodId: resourceGoodId('oil'),
    unitsPerRound: 1,
    poweredYields: { production: 3 },
    fallbackYields: { production: 1 },
  },
  nuclear_power_plant: {
    goodId: resourceGoodId('uranium'),
    unitsPerRound: 1,
    poweredYields: { production: 5 },
    fallbackYields: { production: 1 },
  },
} satisfies Record<string, BuildingFuelDemand>;

export function getBuildingFuelDemand(buildingId: string): BuildingFuelDemand | undefined {
  return (BUILDING_FUEL_DEMANDS as Record<string, BuildingFuelDemand>)[buildingId];
}
