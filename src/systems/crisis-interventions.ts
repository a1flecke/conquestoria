// #1012: player-facing crisis interventions (quarantine, remedy, empire-wide
// containment) — commands that validate and mutate a specific ActiveCrisis. Crisis-
// specific policy; not part of the reusable staged-lifecycle machinery (crisis-lifecycle.ts).
import type { ActiveCrisis, GameState } from '@/core/types';
import type { PendingEvent } from '@/kernel/event-bus';
import { getCityAppeaseCost } from '@/domain/governance';
import { withMajorCiv } from '@/domain/civs';

export function applyQuarantine(
  state: GameState,
  crisisId: string,
  cityId: string,
): { ok: boolean; state: GameState; message: string } {
  const crisis = state.activeCrises?.[crisisId];
  if (!crisis) return { ok: false, state, message: 'No such crisis.' };
  const civ = state.civilizations[crisis.targetCivId];
  if (!civ || civ.isEliminated) return { ok: false, state, message: 'No such civilization.' };
  const city = state.cities[cityId];
  if (!city || !crisis.cityIds.includes(cityId) || city.owner !== crisis.targetCivId) {
    return { ok: false, state, message: 'That city is not affected by this crisis.' };
  }
  if (crisis.quarantinedCityIds?.includes(cityId)) {
    return { ok: false, state, message: 'Already quarantined.' };
  }
  const updated: ActiveCrisis = {
    ...crisis,
    quarantinedCityIds: [...(crisis.quarantinedCityIds ?? []), cityId],
  };
  return {
    ok: true,
    message: 'Quarantined — spread stopped.',
    state: { ...state, activeCrises: { ...(state.activeCrises ?? {}), [crisisId]: updated } },
  };
}

export function applyRemedy(
  state: GameState,
  crisisId: string,
  cityId: string,
): { ok: boolean; state: GameState; message: string } {
  const crisis = state.activeCrises?.[crisisId];
  if (!crisis) return { ok: false, state, message: 'No such crisis.' };
  const city = state.cities[cityId];
  if (!city) return { ok: false, state, message: 'No such city.' };
  if (!crisis.cityIds.includes(cityId) || city.owner !== crisis.targetCivId) {
    return { ok: false, state, message: 'That city is not affected by this crisis.' };
  }
  if (crisis.sabotage !== undefined && Number.isFinite(crisis.sabotage.untilTurn) && crisis.sabotage.untilTurn > state.turn) {
    return { ok: false, state, message: 'Relief efforts are being sabotaged — resolve that first.' };
  }
  if (crisis.remedyCompletionByCity?.[cityId] !== undefined) {
    return { ok: false, state, message: 'A remedy is already underway in this city.' };
  }
  const civ = state.civilizations[crisis.targetCivId];
  if (!civ || civ.isEliminated) {
    return { ok: false, state, message: 'No such civilization.' };
  }
  const cost = getCityAppeaseCost(city);
  if (!Number.isFinite(civ.gold) || civ.gold < cost) {
    return { ok: false, state, message: `Not enough gold — funding a remedy costs ${cost}.` };
  }
  if (!Number.isFinite(state.turn)) {
    return { ok: false, state, message: 'Turn timing is unavailable.' };
  }
  const updated: ActiveCrisis = {
    ...crisis,
    remedyCompletionByCity: { ...(crisis.remedyCompletionByCity ?? {}), [cityId]: state.turn + 2 },
  };
  return {
    ok: true,
    message: `Remedy underway — cured in 2 turns for ${cost} gold.`,
    state: {
      ...withMajorCiv(state, crisis.targetCivId, current => ({ ...current, gold: current.gold - cost })),
      activeCrises: { ...(state.activeCrises ?? {}), [crisisId]: updated },
    },
  };
}

// #919 MR1: nationwide remedy. Gated on the `medicine` tech; starts the standard
// 2-turn remedy in every affected city that doesn't already have one, for the summed
// per-city appease cost (no bulk discount — a discount would reward letting the plague
// spread first). Refuses while a sabotage is freezing remedies. Fires crisis:contained
// exactly once (transition-owned).
export function applyEmpireContainment(
  state: GameState,
  crisisId: string,
): { ok: boolean; state: GameState; message: string; events: readonly PendingEvent[] } {
  const crisis = state.activeCrises?.[crisisId];
  if (!crisis) return { ok: false, state, message: 'No such crisis.', events: [] };
  if (crisis.archetype !== 'outbreak') {
    return { ok: false, state, message: 'Only disease outbreaks can be contained empire-wide.', events: [] };
  }
  const civ = state.civilizations[crisis.targetCivId];
  if (!civ || civ.isEliminated) return { ok: false, state, message: 'No such civilization.', events: [] };
  if (!civ.techState.completed.includes('medicine')) {
    return { ok: false, state, message: 'A nationwide remedy requires the Medicine technology.', events: [] };
  }
  if (!Number.isFinite(state.turn)) {
    return { ok: false, state, message: 'Turn timing is unavailable.', events: [] };
  }
  if (crisis.sabotage !== undefined && Number.isFinite(crisis.sabotage.untilTurn) && crisis.sabotage.untilTurn > state.turn) {
    return { ok: false, state, message: 'Relief efforts are being sabotaged — resolve that first.', events: [] };
  }
  const targetCityIds = crisis.cityIds.filter(id => (
    state.cities[id]?.owner === crisis.targetCivId
    && crisis.remedyCompletionByCity?.[id] === undefined
  ));
  if (targetCityIds.length === 0) {
    return { ok: false, state, message: 'Every affected city already has a remedy underway.', events: [] };
  }
  const goldCost = targetCityIds.reduce((sum, id) => {
    const c = state.cities[id];
    return sum + (c ? getCityAppeaseCost(c) : 0);
  }, 0);
  if (!Number.isFinite(civ.gold) || civ.gold < goldCost) {
    return { ok: false, state, message: `Not enough gold — a nationwide remedy costs ${goldCost}.`, events: [] };
  }

  const remedyCompletionByCity = { ...(crisis.remedyCompletionByCity ?? {}) };
  for (const id of targetCityIds) remedyCompletionByCity[id] = state.turn + 2;

  // Post-cure re-infection immunity is NOT set here: each city gets it uniformly from
  // the tick resolver's remedy-completion block (via cureImmunityWindow), the same as
  // a per-city applyRemedy. Duplicating it here would only risk drift.
  const updated: ActiveCrisis = { ...crisis, remedyCompletionByCity };
  return {
    ok: true,
    message: `Nationwide remedy underway in ${targetCityIds.length} cities for ${goldCost} gold.`,
    state: {
      ...withMajorCiv(state, crisis.targetCivId, current => ({ ...current, gold: current.gold - goldCost })),
      activeCrises: { ...(state.activeCrises ?? {}), [crisisId]: updated },
    },
    events: [{
      type: 'crisis:contained',
      data: { crisisId, civId: crisis.targetCivId, cityCount: targetCityIds.length, goldCost },
    }],
  };
}
