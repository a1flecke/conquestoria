import type { GameState } from '@/core/types';
import { reconcileBorderConfrontations } from '@/systems/border-confrontation';
import type { RoundPhase, RoundPhaseContext } from './types';

/**
 * Housekeeping after every civ has taken its turn: border promises are evaluated and the countdown on cities whose
 * production is disabled ticks down. Unanswered diplomatic requests expire in `finalization`, against the new turn.
 */
function runPostCivHousekeeping(state: GameState, context: RoundPhaseContext): GameState {
  let newState = state;
  // #1766: evaluate accepted border promises after every civ has moved this round, then prune old outcome records.
  newState = reconcileBorderConfrontations(newState, context.bus);

  for (const city of Object.values(newState.cities)) {
    if ((city.productionDisabledTurns ?? 0) > 0) {
      city.productionDisabledTurns = Math.max(0, (city.productionDisabledTurns ?? 0) - 1);
    }
  }
  return newState;
}

export const postCivHousekeepingPhase: RoundPhase = { id: 'post-civ-housekeeping', run: runPostCivHousekeeping };
