import type { GameState } from '../core/types';
import { getGovernanceFreeCapacity, GOVERNOR_LOAD_COST } from './governance-capacity';

/**
 * #928 — governors are an abstract, capped administrative slot, NOT a unit
 * and NOT a dynasty/great-person character (both explicitly out of scope per
 * this arc's own non-goals). "Capped set of assignable administrators" is
 * answered by spending #987's existing governance capacity/load resource --
 * per #928's own cross-link comment: "a governor assignment is a capacity
 * expenditure under a posture" -- rather than inventing a second, parallel
 * scarcity counter. A governor's per-city effect is a flat, attributable
 * unrest-relief row (GOVERNOR_UNREST_RELIEF), added generically inside
 * getUnrestPressureBreakdown (faction-system.ts), independent of the #927
 * ladder's own rows and formulas.
 */
export const GOVERNOR_UNREST_RELIEF = 6;

// Anti-thrash lock, both directions (assign and remove), same rationale as
// GOVERNANCE_POLICY_LOCK_TURNS and FEDERALISM_LOCK_TURNS: without it,
// reassigning a governor to whichever city is currently worst every turn
// would be a free, costless optimization -- the issue's own acceptance
// criterion is that placement is "a real decision", which requires some
// commitment cost to changing your mind.
export const GOVERNOR_REASSIGNMENT_LOCK_TURNS = 5;

export function isCityGoverned(state: GameState, cityId: string): boolean {
  const city = state.cities[cityId];
  if (!city) return false;
  const owner = state.civilizations[city.owner];
  if (!owner || owner.isEliminated) return false;
  return owner.governorAssignments?.[cityId] === true;
}

export function getGovernorLockedUntilTurn(state: GameState, civId: string, cityId: string): number {
  const changedTurn = state.civilizations[civId]?.governorAssignmentChangedTurn?.[cityId];
  return changedTurn === undefined || !Number.isFinite(changedTurn) ? -Infinity : changedTurn + GOVERNOR_REASSIGNMENT_LOCK_TURNS;
}

export function canToggleGovernor(state: GameState, civId: string, cityId: string): boolean {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated || state.cities[cityId]?.owner !== civId || !Number.isFinite(state.turn)) return false;
  return state.turn >= getGovernorLockedUntilTurn(state, civId, cityId);
}

export interface GovernorAssignmentResult {
  ok: boolean;
  state: GameState;
  message: string;
}

export type GovernorAssignmentEligibility = { ok: true } | { ok: false; message: string };

/**
 * The one legality definition for assigning a governor (#1373): `assignGovernor` re-runs it before its first
 * write, and the presentation and opportunity projections ask it. Pass `freeCapacity` when asking about several
 * cities so capacity and load are computed once.
 */
export function getGovernorAssignmentEligibility(
  state: GameState,
  civId: string,
  cityId: string,
  freeCapacity?: number,
): GovernorAssignmentEligibility {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return { ok: false, message: 'Unknown civilization.' };
  const city = state.cities[cityId];
  if (!city || city.owner !== civId) return { ok: false, message: 'You do not own this city.' };
  if (civ.governorAssignments?.[cityId] === true) return { ok: false, message: `${city.name} already has a governor.` };
  if (!canToggleGovernor(state, civId, cityId)) {
    return { ok: false, message: `${city.name} cannot receive a new governor until turn ${getGovernorLockedUntilTurn(state, civId, cityId)}.` };
  }
  const free = freeCapacity ?? getGovernanceFreeCapacity(state, civId);
  if (!Number.isFinite(free) || GOVERNOR_LOAD_COST > free) {
    return { ok: false, message: `Not enough governance capacity to assign a governor (needs ${GOVERNOR_LOAD_COST}, have ${Number.isFinite(free) ? free : 0} free).` };
  }
  return { ok: true };
}

export function assignGovernor(state: GameState, civId: string, cityId: string): GovernorAssignmentResult {
  const civ = state.civilizations[civId];
  const city = state.cities[cityId];
  const eligibility = getGovernorAssignmentEligibility(state, civId, cityId);
  if (!eligibility.ok || !civ || !city) return { ok: false, state, message: eligibility.ok ? 'Unknown civilization.' : eligibility.message };
  return {
    ok: true,
    message: `Governor assigned to ${city.name}.`,
    state: {
      ...state,
      civilizations: {
        ...state.civilizations,
        [civId]: {
          ...civ,
          governorAssignments: { ...civ.governorAssignments, [cityId]: true },
          governorAssignmentChangedTurn: { ...civ.governorAssignmentChangedTurn, [cityId]: state.turn },
        },
      },
    },
  };
}

export function removeGovernor(state: GameState, civId: string, cityId: string): GovernorAssignmentResult {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return { ok: false, state, message: 'Unknown civilization.' };
  const city = state.cities[cityId];
  if (!city || city.owner !== civId) return { ok: false, state, message: 'You do not own this city.' };
  if (civ.governorAssignments?.[cityId] !== true) {
    return { ok: false, state, message: `${city.name} has no governor to remove.` };
  }
  if (!canToggleGovernor(state, civId, cityId)) {
    return {
      ok: false, state,
      message: `${city.name}'s governor cannot be removed until turn ${getGovernorLockedUntilTurn(state, civId, cityId)}.`,
    };
  }
  const { [cityId]: _removed, ...remainingAssignments } = civ.governorAssignments;
  return {
    ok: true,
    message: `Governor removed from ${city.name}.`,
    state: {
      ...state,
      civilizations: {
        ...state.civilizations,
        [civId]: {
          ...civ,
          governorAssignments: remainingAssignments,
          governorAssignmentChangedTurn: { ...civ.governorAssignmentChangedTurn, [cityId]: state.turn },
        },
      },
    },
  };
}

/**
 * Convenience composition, not a distinct mutation: remove then assign. Rolls
 * back to the pristine input `state` (not the post-removal intermediate) if
 * the assign half fails, so a failed move never leaks a bare, uncompensated
 * removal.
 */
export function moveGovernor(
  state: GameState,
  civId: string,
  fromCityId: string,
  toCityId: string,
): GovernorAssignmentResult {
  if (fromCityId === toCityId) {
    const cityName = state.cities[toCityId]?.name ?? 'This city';
    return { ok: false, state, message: `${cityName} already has this governor.` };
  }
  const removed = removeGovernor(state, civId, fromCityId);
  if (!removed.ok) return removed;
  const assigned = assignGovernor(removed.state, civId, toCityId);
  if (!assigned.ok) return { ok: false, state, message: assigned.message };
  return assigned;
}
