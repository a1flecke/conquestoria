import type { WorkingState } from '@/core/working-state';
import type { City } from '@/core/types';
import { requireIndex } from '@/kernel/record-entry';

/**
 * `state` with `city` as the record for its own id, whether that adds a city or replaces one. Every other table, the
 * owner's roster and the map tiles included, stays the caller's job.
 */
export function withCity<S, C extends { readonly id: string }>(
  state: S & { readonly cities: Readonly<Record<string, C>> },
  city: NoInfer<C>,
): S {
  return { ...state, cities: { ...state.cities, [city.id]: city } };
}

/**
 * Puts a changed record for one city on `state`, the caller's own working copy. The record it replaces is never written,
 * so a reference taken earlier keeps the old values: read the city from `state` again afterwards.
 */
export function replaceCity(state: WorkingState, cityId: string, changes: Partial<City>): void {
  state.cities[cityId] = { ...requireIndex(state.cities, cityId), ...changes };
}
