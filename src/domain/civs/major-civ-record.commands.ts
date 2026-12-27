import type { WorkingState } from '@/core/working-state';
import type { Civilization, GameState } from '@/core/types';
import { getMajorCiv } from './civilization-liveness.queries';

/**
 * `state` with the major civilization `id` replaced by `update(civ)`. Returns `state` itself for any other owner kind or
 * a missing id, so a change can never create a partial civilization.
 */
export function withMajorCiv<S extends { readonly civilizations: GameState['civilizations'] }>(
  state: S,
  id: string,
  update: (civ: Civilization) => Civilization,
): S {
  const civ = getMajorCiv(state.civilizations, id);
  return civ ? { ...state, civilizations: { ...state.civilizations, [id]: update(civ) } } : state;
}

/**
 * `withMajorCiv` in place, on a working state the caller owns. It takes the whole state, not its table: TypeScript
 * accepts a published table where a writable one is asked for, but not a published state (#1976).
 */
export function updateMajorCiv(
  state: WorkingState,
  id: string,
  update: (civ: Civilization) => Civilization,
): boolean {
  const civ = getMajorCiv(state.civilizations, id);
  if (!civ) return false;
  state.civilizations[id] = update(civ);
  return true;
}
