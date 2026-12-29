import type { City } from './city.types';

/** Turns a captured city needs before it supplies or bases its new owner's forces. */
export const CAPTURED_CITY_STABILIZATION_TURNS = 5;

export function isCityStabilized(state: Readonly<{ turn: number }>, city: Pick<City, 'conquestTurn'>): boolean {
  if (city.conquestTurn === undefined || !Number.isFinite(city.conquestTurn)) return true;
  if (!Number.isFinite(state.turn)) return false;
  return state.turn - city.conquestTurn >= CAPTURED_CITY_STABILIZATION_TURNS;
}
