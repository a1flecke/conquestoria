import { requireIndex } from '@/systems/record-entry';
/**
 * #1704 (A2): stationing the home guard.
 *
 * The AI trains one land combat unit per city (`HOME_GUARD_SOFT_CAP`, ai-prepared-turn.ts), but every
 * idle combat unit was handed to administrative auto-explore and never came back: measured at turn 90,
 * most AI cities had no defender within a hex and some units stood 13-20 hexes from home. A city with
 * no unit in it can be captured outright.
 *
 * This decides, from the civilization's own units and cities only, which unit should stand in which
 * city. It is pure; basic-ai.ts turns each order into the existing `journey` standing order.
 */
import type { HexCoord } from '@/core/types/hex';
import { getAIStrategicRoles } from '@/systems/unit-strategic-roles';
import { takeFeasible } from '@/ai/ai-feasible-shortlist';
import { mapDistance, hexKey } from '@/systems/hex-utils';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';

type GuardUnitType = Parameters<typeof getAIStrategicRoles>[0];

/** The slice of the world this decision reads: the civilization's own roster, cities and units,
 *  plus the map geometry "nearest" is measured against. */
export interface HomeGuardWorld {
  /** Width and horizontal wrapping only — every generated map wraps, so guard distances must
   *  cross the seam like every other world distance. (A structural field, not the `GameMap`
   *  contract, so this slice does not import the compatibility barrel.) */
  map: { width: number; wrapsHorizontally: boolean };
  civilizations: Record<string, { cities: string[]; units: string[] } | undefined>;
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
  if (!definition || definition.strength <= 0 || (definition.domain ?? 'land') !== 'land') return false;
  const roles = getAIStrategicRoles(unit.type);
  return roles.includes('frontline') || roles.includes('capture');
}

/** How many of the nearest free units a city's order may test for a way there before it waits a round. */
export const HOME_GUARD_REACH_CHECKS = 4;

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
 * #2133: `isStruck` says whether an enemy the civ sees can strike a city this turn. Such a city takes the unit kept
 * roaming: lh-late-era-medium, ai-3's only soldier roamed seven tiles off while an ai-1 tank razed its new city.
 */
export function planHomeGuardStations(
  state: HomeGuardWorld,
  civId: string,
  unavailableUnitIds: ReadonlySet<string>,
  canReach: (unitId: string, destination: HexCoord) => boolean = () => true,
  isHeld: (cityPosition: HexCoord) => boolean = () => false,
  isStruck: (cityPosition: HexCoord) => boolean = () => false,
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
    // The roamer comes first: with no unit to spare, one standing in a city is free to go exploring, unless an enemy
    // can strike that city this turn (#2133).
    if (standing && (stationedUnitIds.length < guards.length - HOME_GUARD_ROAMERS || isStruck(city.position))) {
      stationedUnitIds.push(standing);
    } else {
      unguarded.push(city);
    }
  }

  const free = guards.filter(unitId => !stationedUnitIds.includes(unitId));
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
    if (!enRoute && free.length <= HOME_GUARD_ROAMERS && !isStruck(city.position)) continue;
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
