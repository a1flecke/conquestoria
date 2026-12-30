import type { GameState } from '@/core/types';
import { published } from '@/kernel/event-bus';
import { reconcileBorderConfrontations } from '@/systems/border-confrontation';
import type { RoundPhase, RoundPhaseContext } from './types';

/**
 * Housekeeping after every civ has taken its turn: border promises are evaluated and the countdown on cities whose
 * production is disabled ticks down. Unanswered diplomatic requests expire in `finalization`, against the new turn.
 */
function runPostCivHousekeeping(state: GameState, context: RoundPhaseContext): GameState {
  let newState = state;
  // #1766: evaluate accepted border promises after every civ has moved this round, then prune old outcome records.
  newState = published(context.bus, reconcileBorderConfrontations(newState));

  const cities = { ...newState.cities };
  for (const [cityId, city] of Object.entries(cities)) {
    const disabledTurns = city.productionDisabledTurns ?? 0;
    if (disabledTurns > 0) cities[cityId] = { ...city, productionDisabledTurns: Math.max(0, disabledTurns - 1) };
  }
  return { ...newState, cities };
}

export const postCivHousekeepingPhase: RoundPhase = { id: 'post-civ-housekeeping', run: runPostCivHousekeeping };
