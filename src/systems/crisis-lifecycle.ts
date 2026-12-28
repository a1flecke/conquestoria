// Immediate crisis resolution and city loss. The turn adapter owns staged progression.
import type { ActiveCrisis, GameState } from '@/core/types';
import type { CrisisOutcome } from '@/core/types/world';
import type { EventBus } from '@/kernel/event-bus';

export function resolveCrisis(
  state: GameState,
  crisisId: string,
  outcome: CrisisOutcome,
  bus?: EventBus,
): GameState {
  const crisis = state.activeCrises?.[crisisId];
  if (!crisis) return state;
  const { [crisisId]: _removed, ...rest } = state.activeCrises ?? {};
  bus?.emit('crisis:resolved', { crisisId, flavorId: crisis.flavorId, civId: crisis.targetCivId, outcome });
  return { ...state, activeCrises: rest };
}

function omitCityKey(record: Readonly<Record<string, number>> | undefined, cityId: string): Record<string, number> | undefined {
  if (!record || !(cityId in record)) return record;
  const { [cityId]: _removed, ...rest } = record;
  return rest;
}

export function handleCityLeftCiv(state: GameState, cityId: string, bus?: EventBus): GameState {
  let nextState = state;
  for (const [crisisId, crisis] of Object.entries(state.activeCrises ?? {})) {
    if (!crisis.cityIds.includes(cityId)) continue;
    const cityIds = crisis.cityIds.filter(id => id !== cityId);
    if (cityIds.length === 0) {
      nextState = resolveCrisis(nextState, crisisId, 'abandoned', bus);
    } else {
      const updated: ActiveCrisis = {
        ...crisis,
        cityIds,
        quarantinedCityIds: crisis.quarantinedCityIds?.filter(id => id !== cityId),
        remedyCompletionByCity: omitCityKey(crisis.remedyCompletionByCity, cityId),
        famineSurplusStreakByCity: omitCityKey(crisis.famineSurplusStreakByCity, cityId),
        curedUntilTurn: omitCityKey(crisis.curedUntilTurn, cityId),
      };
      nextState = { ...nextState, activeCrises: { ...(nextState.activeCrises ?? {}), [crisisId]: updated } };
    }
  }
  return nextState;
}
