import { classifyOwner } from '@/kernel/owner-kind';
import type { AIStrategicPlan, AIStrategicRole } from '@/core/types/ai';
import type { HexCoord } from '@/kernel/hex';
import { hexKey } from '@/kernel/hex-utils';
import { areTaggedLandmassesConnected } from '@/systems/landmass-tagger';
import { tilesReachingByLand } from './ai-amphibious-routing';
import type { AIForceDemand } from './ai-unit-assignment';

type KnownMap = Parameters<typeof areTaggedLandmassesConnected>[0];

/** The roles a land unit fills as an army, which closed borders stop (`territorial-access`); civilians and scouts pass. */
const ARMY_ROLES: ReadonlySet<AIStrategicRole> = new Set<AIStrategicRole>([
  'frontline', 'capture', 'ranged', 'siege', 'mobile', 'anti-armor',
]);

const NO_BORDERS: ReadonlySet<string> = new Set();

/**
 * #1934: a land unit staffs a plan only from a city it can march to the plan from. Assignment skips a unit with no
 * route to the plan, but a plan demand was open to every city, so a plan no new soldier could join trained one every
 * round, forever. Two ways that happened:
 *
 * - The plan sits on another landmass (a city just captured, an invasion staged from one): 25 units grew to 167 at
 *   5 cities.
 * - A third civ's closed territory lies between: lh-veteran-small's player seat had 23 soldiers no plan could take and
 *   its capture plan was still ordering frontline units; lh-hotseat-medium and lh-veteran-large did the same.
 *
 * A demand bars the cities that reach no staging tile of a short plan (its target or rally point, or the embark tile
 * of its crossing). When some short plans can be served and others cannot, only the first are asked for; when none can,
 * every city is barred and `landUnreachable` says so. It fails open: landmass tags come from the civ's own known map,
 * a tile it has not tagged counts as reachable, and a city founded after planning is never barred.
 */
export function restrictLandDemandsToReach(
  demands: readonly AIForceDemand[],
  stagingByPlanId: ReadonlyMap<string, readonly HexCoord[]>,
  cities: readonly { id: string; position: HexCoord }[],
  knownMap: KnownMap,
  closedOwnersForPlan: (planId: string) => ReadonlySet<string> = () => NO_BORDERS,
): AIForceDemand[] {
  const reachByKey = new Map<string, ReadonlySet<string>>();
  const armyReach = (planId: string, tile: HexCoord): ReadonlySet<string> => {
    const closed = closedOwnersForPlan(planId);
    const key = `${hexKey(tile)}|${[...closed].sort().join(',')}`;
    const known = reachByKey.get(key);
    if (known) return known;
    const reach = tilesReachingByLand(knownMap, tile, closed);
    reachByKey.set(key, reach);
    return reach;
  };
  return demands.map(demand => {
    // A plan short of room aboard is not short of a soldier, so it says nothing about where one may be trained.
    const short = demand.shortfallBySource.flatMap(({ source, cause, missing }): Array<readonly [string, number]> =>
      source.kind === 'plan' && cause === 'role' && missing > 0 ? [[source.planId, missing]] : []);
    if (short.length === 0 || short.some(([planId]) => !stagingByPlanId.has(planId))) return demand;
    const army = ARMY_ROLES.has(demand.role);
    const serves = (city: { position: HexCoord }, planId: string) => stagingByPlanId.get(planId)!.some(tile => {
      const connected = areTaggedLandmassesConnected(knownMap, city.position, tile);
      return connected === true && army ? armyReach(planId, tile).has(hexKey(city.position)) : connected !== false;
    });
    const served = short.filter(([planId]) => cities.some(city => serves(city, planId)));
    const asked = served.length > 0 ? served : short;
    const landUnitExcludedCityIds = cities
      .filter(city => !asked.some(([planId]) => serves(city, planId)))
      .map(city => city.id)
      .sort();
    const dropped = short.reduce((sum, [, missing]) => sum + missing, 0) - asked.reduce((sum, [, missing]) => sum + missing, 0);
    if (dropped === 0 && landUnitExcludedCityIds.length === 0) return demand;
    return {
      ...demand,
      desired: demand.desired - dropped,
      missing: Math.max(0, demand.missing - dropped),
      ...(landUnitExcludedCityIds.length > 0 ? { landUnitExcludedCityIds } : {}),
      ...(cities.length > 0 && served.length === 0 ? { landUnreachable: true as const } : {}),
    };
  });
}

/** Whether production can do something about this demand: a shortage no city can march a soldier to is not one. */
export function hasServiceableShortage(demand: Pick<AIForceDemand, 'missing' | 'landUnreachable'>): boolean {
  return demand.missing > 0 && !demand.landUnreachable;
}

/**
 * #1693: a capture plan against a major civ this civ is at peace with exists to START that war, and the war is
 * declared once the plan advances (`canDeclareWarForPreparedPlan`), which needs assigned units. Costing its units
 * through the target's still-closed border made every route infinite, so none was ever assigned, the plan never
 * advanced, and its unfilled demand trained soldiers without end (111 units at 4 cities). The target's own border
 * counts as open for the estimate only; movement still refuses the crossing until the war exists.
 */
export function warStartingOwners(
  plans: readonly AIStrategicPlan[],
  knownCities: readonly { id: string; owner: string }[],
  atWarWith: readonly string[],
): ReadonlyMap<string, string> {
  const owners = new Map<string, string>();
  for (const plan of plans) {
    if (plan.objective !== 'capture') continue;
    const targetId = plan.target.id;
    const owner = knownCities.find(city => city.id === targetId)?.owner;
    if (owner && classifyOwner(owner) === 'major' && !atWarWith.includes(owner)) owners.set(plan.id, owner);
  }
  return owners;
}
