import type { Result } from '@/kernel/result';
import type { City, GameState, Unit } from '@/core/types';
import { isAtWar, withCity, withUnit } from '@/domain/civs';
import { mapDistance } from '@/kernel/hex-utils';
import { canInspectCityForViewer } from '@/domain/visibility';

export type PropagandistAction = 'rally' | 'undermine';
export type PropagandistActionFailure =
  | 'missing-unit'
  | 'invalid-unit'
  | 'already-acted'
  | 'used-this-turn'
  | 'missing-city'
  | 'out-of-range'
  | 'wrong-owner'
  | 'not-at-war';

export type PropagandistActionResult = Result<{ state: GameState; message: string }, PropagandistActionFailure, { state: GameState }>;

export type PropagandistActionDenial = PropagandistActionFailure | 'unavailable-to-viewer';

export const PROPAGANDIST_ACTION_DENIAL_MESSAGES: Readonly<Record<PropagandistActionDenial, string>> = {
  'missing-unit': 'That unit is no longer available.',
  'invalid-unit': 'Only a deployed Propagandist can use a civic action.',
  'already-acted': 'This Propagandist has already acted.',
  'used-this-turn': 'This Propagandist already used a civic action this turn.',
  'missing-city': 'That city is no longer available.',
  'out-of-range': 'That city is outside civic action range.',
  'wrong-owner': 'That city or unit is no longer eligible for this civic action.',
  'not-at-war': 'Undermine requires a city belonging to a civilization at war with you.',
  'unavailable-to-viewer': 'That civic action is no longer available.',
};

const ACTION_RANGE = 1;
const PRESSURE_DELTA = 10;
const DIGITAL_DEMOCRACY_RALLY_BONUS = 5;
const CONTEMPLATIVE_TECHNOLOGY_UNDERMINE_REDUCTION = 5;
const MAX_SPY_UNREST = 50;

function resolvePropagandistAction(
  state: GameState,
  unitId: string,
  action: PropagandistAction,
  cityId: string,
): Result<{ unit: Unit; city: City; pressureDelta: number }, PropagandistActionFailure> {
  const unit = state.units[unitId];
  if (!unit || !Number.isFinite(unit.health) || unit.health <= 0) return { ok: false, reason: 'missing-unit' };
  if (unit.type !== 'propagandist' || unit.transportId || unit.airBase) return { ok: false, reason: 'invalid-unit' };
  if (unit.hasActed) return { ok: false, reason: 'already-acted' };
  // #544 contract §19 item 67: "no refresh of once-per-turn special abilities". Seize the
  // Moment grants its extra action by clearing `hasActed`, and this ability has no charge or
  // cooldown of its own, so the once-per-turn gate needs an independent marker -- otherwise
  // one Command Charge buys a second Rally/Undermine in the same turn.
  if (unit.specialActionUsedTurn === state.turn) return { ok: false, reason: 'used-this-turn' };
  const city = state.cities[cityId];
  if (!city) return { ok: false, reason: 'missing-city' };
  if (mapDistance(state.map, unit.position, city.position) > ACTION_RANGE) return { ok: false, reason: 'out-of-range' };

  const owner = state.civilizations[unit.owner];
  if (!owner || owner.isEliminated) return { ok: false, reason: 'wrong-owner' };
  if (action === 'rally') {
    if (city.owner !== unit.owner) return { ok: false, reason: 'wrong-owner' };
    const pressureDelta = PRESSURE_DELTA
      + (owner.techState.completed.includes('digital-democracy') ? DIGITAL_DEMOCRACY_RALLY_BONUS : 0);
    return { ok: true, unit, city, pressureDelta };
  }
  if (city.owner === unit.owner) return { ok: false, reason: 'wrong-owner' };
  const targetOwner = state.civilizations[city.owner];
  if (!targetOwner || targetOwner.isEliminated || !isAtWar(owner.diplomacy, city.owner) || !isAtWar(targetOwner.diplomacy, unit.owner)) {
    return { ok: false, reason: 'not-at-war' };
  }
  const targetHasContemplativeTechnology = targetOwner.techState.completed.includes('contemplative-technology');
  const pressureDelta = Math.max(0, PRESSURE_DELTA
    - (targetHasContemplativeTechnology ? CONTEMPLATIVE_TECHNOLOGY_UNDERMINE_REDUCTION : 0));
  return { ok: true, unit, city, pressureDelta };
}

/** Civic action offers expose only own or currently visible cities. */
export function getPropagandistOffersForViewer(state: GameState, viewerId: string, unitId: string) {
  const unit = state.units[unitId];
  if (state.civilizations[viewerId]?.isEliminated
    || unit?.type !== 'propagandist'
    || unit.owner !== viewerId
    || unit.transportId
    || unit.airBase
    || (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))) return [];

  const offers: { action: PropagandistAction; cityId: string; cityName: string }[] = [];
  for (const city of Object.values(state.cities)) {
    if (!canInspectCityForViewer(state, viewerId, city.id)) continue;
    const action = city.owner === viewerId ? 'rally' : 'undermine';
    // Rally at zero pressure is legal but offers no benefit to either caller.
    if ((action === 'undermine' || city.spyUnrestBonus > 0)
      && resolvePropagandistAction(state, unitId, action, city.id).ok) {
      offers.push({ action, cityId: city.id, cityName: city.name });
    }
  }
  return offers.sort((left, right) => left.cityId.localeCompare(right.cityId));
}

/** Resolve again before consuming the action or touching the city. */
export function usePropagandistAction(
  state: GameState,
  unitId: string,
  action: PropagandistAction,
  cityId: string,
): PropagandistActionResult {
  const eligibility = resolvePropagandistAction(state, unitId, action, cityId);
  if (!eligibility.ok) return { ...eligibility, state };

  const { unit, city, pressureDelta } = eligibility;
  const currentSpyUnrest = Number.isFinite(city.spyUnrestBonus) ? Math.max(0, city.spyUnrestBonus) : 0;
  const spyUnrestBonus = action === 'rally'
    ? Math.max(0, currentSpyUnrest - pressureDelta)
    : Math.min(MAX_SPY_UNREST, currentSpyUnrest + pressureDelta);
  // Movement legality doesn't read hasActed, so spend movement here too.
  const spentUnit = {
    ...unit,
    hasActed: true,
    movementPointsLeft: 0,
    ...(Number.isFinite(state.turn) ? { specialActionUsedTurn: state.turn } : {}),
  };
  return {
    ok: true,
    state: withUnit(withCity(state, { ...city, spyUnrestBonus }), spentUnit),
    message: action === 'rally'
      ? `${city.name} rallies against unrest.`
      : `${city.name} faces a visible misinformation campaign.`,
  };
}
