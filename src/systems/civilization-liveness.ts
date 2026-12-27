import type { WorkingState } from '@/core/working-state';
import type { Civilization, GameState, Unit } from '@/core/types';
import { isMajorCivOwner } from '@/kernel/owner-kind';
import { getOwnedUnits } from '@/systems/unit-ownership';

export type CivilizationLivenessState = Pick<GameState, 'civilizations' | 'cities' | 'units'>;

export type CivilizationLiveness =
  | { living: true; reason: 'city' | 'settler' }
  | { living: false; reason: 'not-major' | 'eliminated' | 'no-survival-assets' };

function isSurvivingSettler(state: CivilizationLivenessState, unit: Unit): boolean {
  if (unit.type !== 'settler' || !Number.isFinite(unit.health) || unit.health <= 0) {
    return false;
  }
  if (!unit.transportId) return true;

  const host = state.units[unit.transportId];
  return Boolean(
    host
      && host.id !== unit.id
      && !host.transportId
      && host.owner === unit.owner
      && Number.isFinite(host.health)
      && host.health > 0
      && host.cargoUnitIds?.includes(unit.id),
  );
}

export function getCivilizationLiveness(
  state: CivilizationLivenessState,
  civId: string,
): CivilizationLiveness {
  const civilization = state.civilizations[civId];
  if (!isMajorCivOwner(civId) || !civilization) {
    return { living: false, reason: 'not-major' };
  }
  if (civilization.isEliminated === true) {
    return { living: false, reason: 'eliminated' };
  }
  if (Object.values(state.cities).some(city => city.owner === civId)) {
    return { living: true, reason: 'city' };
  }
  if (getOwnedUnits(state, civId).some(unit => isSurvivingSettler(state, unit))) {
    return { living: true, reason: 'settler' };
  }
  return { living: false, reason: 'no-survival-assets' };
}

// #1975: typed access to `GameState.civilizations`. The record is keyed by major-civilization id only; barbarians,
// pirates, minor civs, rebels, beasts and crisis forces live elsewhere, and an id can be stale. A plain
// `civilizations[id]` types as `Civilization` regardless, which is how 910d95e6a's capture code injected a partial civ
// for a barbarian owner. These helpers make the missing case explicit; `tsconfig.strict-index.json` and
// `scripts/strict-index-ratchet.mjs` keep new unchecked lookups out.

type CivRecord = Readonly<Record<string, Civilization>>;

/** The major civilization `id`, or undefined for any other owner kind, a stale id or an inherited key. */
export function getMajorCiv<C>(civilizations: Readonly<Record<string, C>>, id: string): C | undefined {
  if (!isMajorCivOwner(id) || !Object.hasOwn(civilizations, id)) return undefined;
  return civilizations[id];
}

/** The major civilization `id`; throws, naming `context`, when there is none. For callers whose id is known-major. */
export function requireMajorCiv(civilizations: CivRecord, id: string, context: string): Civilization {
  if (!isMajorCivOwner(id)) throw new Error(`${context}: '${id}' is not a major civilization`);
  const civ = getMajorCiv(civilizations, id);
  if (!civ) throw new Error(`${context}: no major civilization '${id}'`);
  return civ;
}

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
