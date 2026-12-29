import { requireIndex } from '@/kernel/record-entry';
/**
 * #1704 (A2): stationing the home guard.
 *
 * The AI trains one land combat unit per city (`HOME_GUARD_SOFT_CAP`), but every
 * idle combat unit was handed to administrative auto-explore and never came back: measured at turn 90,
 * most AI cities had no defender within a hex and some units stood 13-20 hexes from home. A city with
 * no unit in it can be captured outright.
 *
 * This decides, from the civilization's own units and cities only, which unit should stand in which
 * city. It is pure; ai-idle-units.ts turns each order into the existing `journey` standing order.
 */
import type { HexCoord } from '@/kernel/hex';
import { getAIStrategicRoles, isLandPathfinderHull } from '@/systems/unit-strategic-roles';
import { takeFeasible } from '@/engine/ai/ai-feasible-shortlist';
import { mapDistance, hexKey } from '@/kernel/hex-utils';
import { UNIT_DEFINITIONS } from '@/domain/roster';

type GuardUnitType = Parameters<typeof getAIStrategicRoles>[0];

/** The slice of the world this decision reads: the civilization's own roster, cities and units,
 *  plus the map geometry "nearest" is measured against. */
export interface HomeGuardWorld {
  /** Width and horizontal wrapping only — every generated map wraps, so guard distances must
   *  cross the seam like every other world distance. (A structural field, not the `GameMap`
   *  contract, so this slice does not import the compatibility barrel.) */
  map: { width: number; wrapsHorizontally: boolean };
  civilizations: Record<string, { readonly cities: readonly string[]; readonly units: readonly string[] } | undefined>;
  cities: Record<string, { id: string; owner: string; position: HexCoord } | undefined>;
  units: Record<string, {
    type: GuardUnitType;
    position: HexCoord;
    transportId?: string;
    airBase?: unknown;
    committedToRouteId?: string;
    automation?: { mode: string; destination?: HexCoord };
  } | undefined>;
}

/**
 * #1704: one land combat unit per city, up to this many, is asked for even at peace. Before it, a
 * combat unit was demanded only by a defense plan (a *visible* threat), an objective or an observed
 * enemy capability, so an unthreatened AI kept its starting warrior for the whole game: a measured
 * five-city empire fielded one warrior at turn 70 while its cities idled. Difficulty-invariant.
 */
export const HOME_GUARD_SOFT_CAP = 6;

/** Land combat units left free to explore rather than stand guard. The demand asks for this many extra. */
export const HOME_GUARD_ROAMERS = 1;

export interface HomeGuardStations {
  /** Units that already stand in one of their owner's cities as its guard. They do not explore. */
  stationedUnitIds: string[];
  /** A unit to send, and the city it should stand in. At most one per unguarded city. */
  orders: Array<{ unitId: string; cityId: string }>;
}

function canGuard(state: HomeGuardWorld, unitId: string): boolean {
  const unit = state.units[unitId];
  if (!unit || unit.transportId || unit.airBase || unit.committedToRouteId) return false;
  const definition = UNIT_DEFINITIONS[unit.type];
  if (definition.strength <= 0 || (definition.domain ?? 'land') !== 'land') return false;
  const roles = getAIStrategicRoles(unit.type);
  return roles.includes('frontline') || roles.includes('capture');
}

/** How many of the nearest free units a city's order may test for a way there before it waits a round. */
const HOME_GUARD_REACH_CHECKS = 4;

/**
 * `unavailableUnitIds` are units a plan, recovery or an upgrade route already claims this round; they
 * are neither counted as a guard nor sent. Deterministic: cities in roster order (capital first),
 * nearest unit first, ties broken by unit id.
 *
 * #1934: `canReach` says whether a unit has a way to a city. The nearest unit is sent only if it has one, else the
 * next nearest (#1922: pick the best, then check it, is the same bug with n = 1). lh-veteran-small: ai-1's nearest
 * free warriors could reach their cities only through a peaceful neighbour's closed territory; each was ordered
 * there, refused, and ordered again every round. `isHeld` says whether another civ's unit stands, in sight, on a city's
 * tile; that city gets no order this round.
 *
 * `mustHold` says a city may not give up its guard, even to keep a unit roaming. #2133: an enemy the civ sees can strike
 * it this turn (lh-late-era-medium: ai-3's only soldier roamed seven tiles off while an ai-1 tank razed its new city).
 * #1934: the civ is at war with a major civ (lh-veteran-small: the unit kept roaming walked out of a guarded city).
 *
 * #2308: `orderedUnitIds` are soldiers the army has given their orders this round. One that stands in a city is its
 * guard; none is sent anywhere, or it would walk home from a siege at the start of every round and march back again.
 */
export function planHomeGuardStations(
  state: HomeGuardWorld,
  civId: string,
  unavailableUnitIds: ReadonlySet<string>,
  canReach: (unitId: string, destination: HexCoord) => boolean = () => true,
  isHeld: (cityPosition: HexCoord) => boolean = () => false,
  mustHold: (cityPosition: HexCoord) => boolean = () => false,
  orderedUnitIds: ReadonlySet<string> = new Set(),
): HomeGuardStations {
  const civ = state.civilizations[civId];
  if (!civ) return { stationedUnitIds: [], orders: [] };
  const cities = civ.cities
    .map(cityId => state.cities[cityId])
    .filter((city): city is NonNullable<typeof city> => city != null && city.owner === civId);
  const guards = civ.units.filter(unitId => !unavailableUnitIds.has(unitId) && canGuard(state, unitId)).sort();

  const stationedUnitIds: string[] = [];
  const unguarded: typeof cities = [];
  for (const city of cities) {
    const key = hexKey(city.position);
    const standing = guards.find(unitId =>
      !stationedUnitIds.includes(unitId) && hexKey(requireIndex(state.units, unitId).position) === key);
    // The roamer comes first: with no unit to spare, one standing in a city is free to go exploring, unless the city
    // must hold it (#2133, #1934).
    if (standing && (stationedUnitIds.length < guards.length - HOME_GUARD_ROAMERS || mustHold(city.position))) {
      stationedUnitIds.push(standing);
    } else {
      unguarded.push(city);
    }
  }

  const free = guards.filter(unitId => !stationedUnitIds.includes(unitId) && !orderedUnitIds.has(unitId));
  const orders: HomeGuardStations['orders'] = [];
  for (const city of unguarded) {
    // #1934: no guard can enter a city another civ's unit stands in; it waits for that unit to leave. lh-veteran-large:
    // a guard was ordered into a city a foreign missionary stood in, refused at the gate, and ordered again each round.
    if (isHeld(city.position)) continue;
    // A unit already walking to this city keeps the job; otherwise the nearest free one takes it.
    const enRoute = free.find(unitId => {
      const automation = requireIndex(state.units, unitId).automation;
      return automation?.mode === 'journey' && automation.destination !== undefined
        && hexKey(automation.destination) === hexKey(city.position);
    });
    // Keep one unit roaming: exploration is what finds the next city site (ai-simulation.md, #1064),
    // and a civ whose only soldier stood guard stopped expanding.
    if (!enRoute && free.length <= HOME_GUARD_ROAMERS && !mustHold(city.position)) continue;
    // straight-line: ranks for takeFeasible, which keeps the first that can march there
    const chosen = enRoute ?? takeFeasible([...free].sort((left, right) =>
      mapDistance(state.map, requireIndex(state.units, left).position, city.position) - mapDistance(state.map, requireIndex(state.units, right).position, city.position)
      || left.localeCompare(right)), {
      want: 1, maxChecks: HOME_GUARD_REACH_CHECKS, isFeasible: unitId => canReach(unitId, city.position),
    })[0];
    if (!chosen) break;
    free.splice(free.indexOf(chosen), 1);
    orders.push({ unitId: chosen, cityId: city.id });
  }
  return { stationedUnitIds, orders };
}

/**
 * #2578: a scout out on an unexplored frontier across the continent cannot reach an interior city in time anyway,
 * and recalling it from 25-40 hexes away leaves the rest of the landmass unexplored for the duration of a long war.
 * Only scouts within this radius (~3-4 turns of movement) are pulled into city watch.
 */
export const SCOUT_WATCH_MAX_DISTANCE = 10;

/**
 * #2570: at war, a scout keeps a city no soldier stands in: an enemy that finds nobody there walks in. It takes nobody from
 * the army. The nearest scout with a way there goes, so one that stands in such a city stays until a soldier comes.
 */
export function planScoutWatch(
  state: HomeGuardWorld,
  civId: string,
  unavailableUnitIds: ReadonlySet<string>,
  canReach: (unitId: string, destination: HexCoord) => boolean,
  isHeld: (cityPosition: HexCoord) => boolean,
): HomeGuardStations['orders'] {
  const civ = state.civilizations[civId];
  if (!civ) return [];
  const manned = new Set(civ.units.filter(unitId => canGuard(state, unitId)).map(unitId => hexKey(requireIndex(state.units, unitId).position)));
  const scouts = civ.units.filter(unitId => {
    const unit = state.units[unitId];
    return unit && !unit.transportId && !unavailableUnitIds.has(unitId) && isLandPathfinderHull(unit.type);
  });
  const ways = civ.cities.flatMap(cityId => {
    const city = state.cities[cityId];
    if (!city || city.owner !== civId || manned.has(hexKey(city.position)) || isHeld(city.position)) return [];
    return scouts.flatMap(unitId => {
      const tiles = mapDistance(state.map, requireIndex(state.units, unitId).position, city.position);
      return tiles <= SCOUT_WATCH_MAX_DISTANCE ? [{ unitId, cityId, position: city.position, tiles }] : [];
    });
  })
    // straight-line: ranks the pairs; one without a way is passed over below
    .sort((left, right) => left.tiles - right.tiles || left.cityId.localeCompare(right.cityId) || left.unitId.localeCompare(right.unitId));
  const orders: HomeGuardStations['orders'] = [];
  for (const { unitId, cityId, position } of ways) {
    if (orders.some(order => order.unitId === unitId || order.cityId === cityId) || !canReach(unitId, position)) continue;
    orders.push({ unitId, cityId });
  }
  return orders;
}

/**
 * #1934: at war, the guard each of the civ's cities holds as its garrison: the weakest unit that can guard, standing in
 * the city, ties broken by unit id. Only that city's defence plan may take it (`garrisonCityId`), so an offensive plan
 * short of a soldier asks production for one instead of emptying the city. lh-veteran-small: at war, plans claimed
 * every soldier and 30% of the AI's city-rounds had no defender in them. Pure: own cities and units only.
 */
export function chooseWarGarrisons(state: HomeGuardWorld, civId: string): ReadonlyMap<string, string> {
  const civ = state.civilizations[civId];
  if (!civ) return new Map();
  const guardsByTile = new Map<string, Array<{ unitId: string; strength: number }>>();
  for (const unitId of civ.units) {
    const unit = state.units[unitId];
    if (!unit || !canGuard(state, unitId)) continue;
    const key = hexKey(unit.position);
    guardsByTile.set(key, [...(guardsByTile.get(key) ?? []), { unitId, strength: UNIT_DEFINITIONS[unit.type].strength }]);
  }
  const garrisons = new Map<string, string>();
  for (const cityId of civ.cities) {
    const city = state.cities[cityId];
    if (!city || city.owner !== civId) continue;
    const weakest = [...(guardsByTile.get(hexKey(city.position)) ?? [])]
      .sort((left, right) => left.strength - right.strength || left.unitId.localeCompare(right.unitId)).at(0);
    if (weakest) garrisons.set(weakest.unitId, cityId);
  }
  return garrisons;
}

