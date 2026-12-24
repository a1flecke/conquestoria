import type { WorkingState } from '@/core/working-state';
import type { City, GameState } from '@/core/types';
import { requireIndex } from '@/systems/record-entry';

/**
 * Canonical owned-city resolution (#1019).
 *
 * `city.owner` is authoritative for ownership. `civ.cities` and `minorCiv.cityId`
 * are denormalized indexes that may carry ordering or capital semantics; callers
 * that need those properties should continue to use the roster directly.
 *
 * Returns all live cities whose `owner` matches `ownerId`. Works for major
 * civilizations, minor civs, and unsupported owner kinds (the latter return an
 * empty result).
 */
export function getOwnedCities(state: { readonly cities: GameState['cities'] }, ownerId: string): readonly City[] {
  return Object.values(state.cities ?? {}).filter(city => city.owner === ownerId);
}

/**
 * Puts a changed record for one city on `state`, the caller's own working copy. The record it replaces is never written,
 * so a reference taken earlier keeps the old values: read the city from `state` again afterwards.
 */
export function replaceCity(state: WorkingState, cityId: string, changes: Partial<City>): void {
  state.cities[cityId] = { ...requireIndex(state.cities, cityId), ...changes };
}

/**
 * Count of cities owned by `ownerId`. Equivalent to `getOwnedCities(...).length`
 * but avoids allocating an intermediate array.
 */
export function getOwnedCityCount(state: { readonly cities: GameState['cities'] }, ownerId: string): number {
  let count = 0;
  for (const city of Object.values(state.cities ?? {})) {
    if (city.owner === ownerId) count += 1;
  }
  return count;
}
