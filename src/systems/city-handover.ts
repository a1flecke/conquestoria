import type { GameState } from '@/core/types';
import { withCity } from './city-record';
import { withdrawOwnSpiesFromCity } from './spy-city-transitions';
import { transferLegendaryWondersForCity } from './legendary-wonder-ownership';
import { beginCityMaterialOccurrence } from './city-production-materials';
import { getReservedNationalProjectKeys } from './national-project-system';

/**
 * What belongs to a city, or is placed in it, when it changes hands: its wonders follow it (#1755), the new owner's
 * spies inside it come home (#1934), and a one-per-empire project the new owner has elsewhere leaves its queue (#2308).
 * Every path that changes a city's owner (capture, occupation, breakaway reconquest and secession) calls this one
 * function; `legendary-wonder-ownership` is imported only from here (`city-handover.test.ts`), so a new path cannot
 * move the wonders and forget the rest.
 */
export function handOverCity(state: GameState, cityId: string, newOwnerId: string): GameState {
  const withWonders = transferLegendaryWondersForCity(state, cityId, newOwnerId);
  return withdrawOwnSpiesFromCity(leaveProjectsHeldElsewhere(withWonders, cityId, newOwnerId), cityId, newOwnerId);
}

/**
 * A city keeps its queue when it falls. A national project the new owner has built, or is building, in another city
 * leaves that queue here: nothing later stops two cities of one empire from working on the same project. As with any
 * queue edit, the stored production belongs to the item in front and goes with it.
 */
function leaveProjectsHeldElsewhere(state: GameState, cityId: string, newOwnerId: string): GameState {
  const city = state.cities[cityId];
  if (!city || city.productionQueue.length === 0) return state;
  const elsewhere = getReservedNationalProjectKeys(withCity(state, { ...city, productionQueue: [] }), newOwnerId);
  const productionQueue = city.productionQueue.filter(item => !elsewhere.has(`${newOwnerId}:${item}`));
  if (productionQueue.length === city.productionQueue.length) return state;
  const headLeft = productionQueue[0] !== city.productionQueue[0];
  const next = withCity(state, { ...city, productionQueue, productionProgress: headLeft ? 0 : city.productionProgress });
  return headLeft ? beginCityMaterialOccurrence(next, cityId) : next;
}
