import type { HexCoord } from '@/core/types/hex';
import { areTaggedLandmassesConnected } from '@/systems/landmass-tagger';
import type { AIForceDemand } from './ai-unit-assignment';

type KnownMap = Parameters<typeof areTaggedLandmassesConnected>[0];

/**
 * #1934: a land unit staffs a plan only from the plan's own landmass. Assignment skips a unit with no route to the
 * plan, but a plan demand was open to every city, so a short plan on an island (a city just captured, an invasion
 * staged from one) had mainland cities train a soldier every round that could never join it, forever: 25 units grew
 * to 167 at 5 cities. A plan demand now bars the cities known to sit on another landmass than every staging tile of
 * a short plan (its target or rally point, or the embark tile of its crossing). It fails open: landmass tags come
 * from the civ's own known map, a tile it has not tagged counts as reachable, and a city founded after planning is
 * never barred.
 */
export function restrictLandDemandsToStagingLandmass(
  demands: readonly AIForceDemand[],
  stagingByPlanId: ReadonlyMap<string, readonly HexCoord[]>,
  cities: readonly { id: string; position: HexCoord }[],
  knownMap: KnownMap,
): AIForceDemand[] {
  return demands.map(demand => {
    if (!demand.missingByPlanId) return demand;
    const shortPlanIds = Object.entries(demand.missingByPlanId)
      .filter(([, missing]) => missing > 0)
      .map(([planId]) => planId);
    if (shortPlanIds.length === 0 || shortPlanIds.some(planId => !stagingByPlanId.has(planId))) return demand;
    const staging = shortPlanIds.flatMap(planId => stagingByPlanId.get(planId)!);
    const landUnitExcludedCityIds = cities
      .filter(city => staging.every(tile => areTaggedLandmassesConnected(knownMap, city.position, tile) === false))
      .map(city => city.id)
      .sort();
    return landUnitExcludedCityIds.length > 0 ? { ...demand, landUnitExcludedCityIds } : demand;
  });
}
