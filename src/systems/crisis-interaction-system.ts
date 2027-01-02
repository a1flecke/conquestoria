import type { Result } from '@/kernel/result';
import { requireIndex } from '@/kernel/record-entry';
import type { ActiveCrisis, City, GameState } from '@/core/types';
import type { CommandOutcome } from '@/kernel/event-bus';
import { getCityAppeaseCost } from '@/domain/governance';
import { resolveWorldPressureFlags, withMajorCiv } from '@/domain/civs';
import {
  getCrisisInteractionDefinition,
  resolveInteractionTechRequired,
  applyInteractionReputation,
} from './crisis-interaction-definitions';

// Re-exported for existing callers (main.ts, crisis-system.ts, tests) -- the actual
// definitions live in crisis-interaction-definitions.ts, a leaf module with no
// faction-system.ts/cities dependency, so espionage-system.ts can import them
// directly without the circular import this file's own faction-system.ts dependency
// (below, for send_aid's gold cost) would otherwise create. See that file's header
// comment for the full cycle.
export {
  CRISIS_INTERACTION_DEFINITIONS,
  getCrisisInteractionDefinition,
  resolveInteractionTechRequired,
  getActiveCrisisForCiv,
  applyInteractionReputation,
  applyOpportunisticWarPenaltyIfCrisisStruck,
} from './crisis-interaction-definitions';

// The city a send-aid payment is priced/applied against: the most populous city among
// the crisis's own cityIds (works for outbreak and famine (#590 MR3), where cityIds are
// the afflicted cities, and catastrophe, where cityIds is the single devastated-tile
// owner's city).
function getSendAidCity(state: GameState, crisis: ActiveCrisis): City | undefined {
  return crisis.cityIds
    .map(id => state.cities[id])
    .filter((city): city is City => Boolean(city))
    .sort((a, b) => b.population - a.population || a.id.localeCompare(b.id))[0];
}

export type SendAidFailureReason =
  | 'no-tech' | 'already-aided' | 'not-enough-gold' | 'unknown-civ' | 'flag-off' | 'no-crisis';

// goldCost and the missing techId ride along on every failure branch where they're
// computable (i.e. once a real crisis+city exists), not just the branches that
// specifically test them -- the diplomacy panel shows both in the disabled-button
// tooltip regardless of which gate actually failed, so "Send Aid (75 Gold)" never
// degrades to a bare "?" once the player has already located the right crisis.
export function canSendAid(
  state: GameState,
  actorCivId: string,
  crisisId: string,
): Result<{ goldCost: number }, SendAidFailureReason, { goldCost?: number; techId?: string }> {
  if (resolveWorldPressureFlags(state.settings).aiCrisisInteractions === 'off') {
    return { ok: false, reason: 'flag-off' };
  }
  const actor = state.civilizations[actorCivId];
  if (!actor) return { ok: false, reason: 'unknown-civ' };

  const crisis = state.activeCrises?.[crisisId];
  if (!crisis || crisis.targetCivId === actorCivId) return { ok: false, reason: 'no-crisis' };

  const city = getSendAidCity(state, crisis);
  const goldCost = city ? getCityAppeaseCost(city) : undefined;

  if (crisis.aidedByCivIds?.includes(actorCivId)) {
    return { ok: false, reason: 'already-aided', goldCost };
  }

  const def = getCrisisInteractionDefinition('send_aid')!;
  const techRequired = resolveInteractionTechRequired(def, crisis.archetype);
  if (techRequired === undefined || (techRequired !== null && !actor.techState.completed.includes(techRequired))) {
    return { ok: false, reason: 'no-tech', goldCost, techId: techRequired ?? undefined };
  }

  if (!city || goldCost === undefined) return { ok: false, reason: 'no-crisis' };
  if (!Number.isFinite(actor.gold) || actor.gold < goldCost) return { ok: false, reason: 'not-enough-gold', goldCost };

  return { ok: true, goldCost };
}

// Outbreak and famine (#590 MR3: famine is outbreak-shaped here): pays the target's
// remedy cost from the ACTOR's treasury and writes the same remedyCompletionByCity
// record applyRemedy would (crisis-system.ts's tick reads that record unchanged either
// way) -- never call applyRemedy itself, it deducts the TARGET's gold. Catastrophe: the
// actor's payment is credited to the target civ as relief gold instead. All archetypes:
// aidedByCivIds enforces once-per-crisis-per-actor, reputation moves bilaterally
// (actor<->target, actor<->every witness), and crisis:aid-sent fires once.
export function applySendAid(
  state: GameState,
  actorCivId: string,
  crisisId: string,
): CommandOutcome<GameState> {
  const check = canSendAid(state, actorCivId, crisisId);
  if (!check.ok) return { state, events: [] };

  const crisis = requireIndex(state.activeCrises!, crisisId);
  const city = getSendAidCity(state, crisis)!;

  const safeCost = Number.isFinite(check.goldCost) ? Math.max(0, check.goldCost) : 0;
  let nextState: GameState = withMajorCiv(state, actorCivId, current => ({
    ...current,
    gold: Math.max(0, (Number.isFinite(current.gold) ? current.gold : 0) - safeCost),
  }));

  if (crisis.archetype === 'catastrophe') {
    const targetCiv = nextState.civilizations[crisis.targetCivId];
    if (targetCiv) {
      nextState = withMajorCiv(nextState, crisis.targetCivId, current => ({
        ...current,
        gold: (Number.isFinite(current.gold) ? current.gold : 0) + check.goldCost,
      }));
    }
  }

  const updatedCrisis: ActiveCrisis = {
    ...crisis,
    aidedByCivIds: [...(crisis.aidedByCivIds ?? []), actorCivId],
    // #590 MR3: famine is outbreak-shaped for send_aid purposes (writes the same
    // remedyCompletionByCity record applyRemedy would). Catastrophe stays the only
    // gold-credit archetype.
    ...((crisis.archetype === 'outbreak' || crisis.archetype === 'famine') ? {
      remedyCompletionByCity: { ...(crisis.remedyCompletionByCity ?? {}), [city.id]: nextState.turn + 2 },
    } : {}),
  };
  nextState = {
    ...nextState,
    activeCrises: { ...nextState.activeCrises, [crisisId]: updatedCrisis },
  };

  nextState = applyInteractionReputation(
    nextState, actorCivId, crisis.targetCivId, getCrisisInteractionDefinition('send_aid')!,
  );

  return {
    state: nextState,
    events: [{
      type: 'crisis:aid-sent',
      data: { crisisId, actorCivId, targetCivId: crisis.targetCivId, goldCost: check.goldCost },
    }],
  };
}
