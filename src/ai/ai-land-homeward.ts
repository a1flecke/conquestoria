import type { GameState, HexCoord, Unit } from './ai-perception';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { entryOf } from '@/systems/record-entry';
import { takeFeasible } from './ai-feasible-shortlist';
import { getOperationalRoute, type AIOperationalRouting } from './ai-operational-routing';

/** Cities tried as the end of the way home, nearest first; each costs one shared route search. */
const HOMEWARD_CITY_CHECKS = 3;

/**
 * #2210: how far a withdrawing land unit gets this turn on its way home, on foot: the last tile of its known route to
 * the nearest own city on its landmass that is in `reachable`. The straight-line rule stops wherever water or a border
 * lies between a unit and home, as it did for ships (#1866): beside city-10 in lh-hotseat-medium a wounded warrior stood
 * for 70 rounds, out of supply, and kept that side of the city from every other attacker. `null` when no way home is
 * known, or none of it is open this turn; the straight-line rule then decides.
 */
export function landHomewardStep(
  state: GameState,
  unit: Unit,
  cities: readonly HexCoord[],
  reachable: ReadonlySet<string>,
  routing: AIOperationalRouting,
): HexCoord | null {
  const landmass = entryOf(state.map.tiles, hexKey(unit.position))?.regionKey;
  const nearest = cities
    .filter(city => entryOf(state.map.tiles, hexKey(city))?.regionKey === landmass)
    .map(city => ({ city, distance: mapDistance(state.map, unit.position, city) }))
    // straight-line: ranks for takeFeasible, which keeps the first with a route home
    .sort((left, right) => left.distance - right.distance || hexKey(left.city).localeCompare(hexKey(right.city)));
  const home = takeFeasible(nearest, {
    want: 1,
    maxChecks: HOMEWARD_CITY_CHECKS,
    isFeasible: ({ city }) => getOperationalRoute(state, unit, city, routing) !== null,
  }).at(0);
  const route = home ? getOperationalRoute(state, unit, home.city, routing) : null;
  const step = route?.slice(1).filter(coord => reachable.has(hexKey(coord))).at(-1);
  return step ? { ...step } : null;
}
