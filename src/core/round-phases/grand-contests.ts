import type { GameState } from '@/core/types';
import { processGrandContestsTurn } from '@/systems/grand-contest-system';
import type { RoundPhase, RoundPhaseContext } from './types';

/**
 * #1693 Grand Contests: enrol, publish standings, close and open contests. Runs after `economy` because a newly
 * enrolled civ's contest wealth reads the treasury the economy has just settled.
 */
function runGrandContests(state: GameState, context: RoundPhaseContext): GameState {
  return processGrandContestsTurn(state, context.bus);
}

export const grandContestsPhase: RoundPhase = { id: 'grand-contests', run: runGrandContests };
