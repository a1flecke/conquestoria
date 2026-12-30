// Immediate crisis resolution and city loss. The turn adapter owns staged progression.
import type { ActiveCrisis, GameState } from '@/core/types';
import type { CrisisOutcome } from '@/core/types/world';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import { removeUnits } from '@/domain/units';
import { dismissPirateFaction } from './pirate-ecology';

export function resolveCrisis(
  state: GameState,
  crisisId: string,
  outcome: CrisisOutcome,
): CommandOutcome<GameState> {
  const crisis = state.activeCrises?.[crisisId];
  if (!crisis) return { state, events: [] };
  const { [crisisId]: _removed, ...rest } = state.activeCrises ?? {};
  return {
    state: { ...state, activeCrises: rest },
    events: [{ type: 'crisis:resolved', data: { crisisId, flavorId: crisis.flavorId, civId: crisis.targetCivId, outcome } }],
  };
}

function omitCityKey(record: Readonly<Record<string, number>> | undefined, cityId: string): Record<string, number> | undefined {
  if (!record || !(cityId in record)) return record;
  const { [cityId]: _removed, ...rest } = record;
  return rest;
}

/**
 * A corsair fleet comes for one city and only its hunt gives it a purpose, so it leaves when that ends unfought, as it
 * does when its target civilization dies. One that stayed lay idle until a load made a pirate faction of it (#2310).
 */
function huntedFleetSailsOff(state: GameState, crisis: ActiveCrisis): CommandOutcome<GameState> {
  const entityId = crisis.huntEntityId;
  if (!entityId) return { state, events: [] };
  if (state.pirates?.factions[entityId]) {
    return dismissPirateFaction(state, entityId);
  }
  const fleet = state.pirateFleets?.[entityId];
  if (!fleet) return { state, events: [] };
  const removed = removeUnits(state, [fleet.unitId], { reason: 'eliminated' });
  return {
    state: removed.state,
    events: removed.endedRoutes.map(route => ({ type: 'trade:route-ended' as const, data: route })),
  };
}

export function handleCityLeftCiv(state: GameState, cityId: string): CommandOutcome<GameState> {
  let nextState = state;
  const events: PendingEvent[] = [];
  for (const [crisisId, crisis] of Object.entries(state.activeCrises ?? {})) {
    if (!crisis.cityIds.includes(cityId)) continue;
    const cityIds = crisis.cityIds.filter(id => id !== cityId);
    if (cityIds.length === 0) {
      const resolved = resolveCrisis(nextState, crisisId, 'abandoned');
      events.push(...resolved.events);
      const sailed = huntedFleetSailsOff(resolved.state, crisis);
      events.push(...sailed.events);
      nextState = sailed.state;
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
  return { state: nextState, events };
}
