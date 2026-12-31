import { published } from '@/kernel/event-bus';
import { processGrandContestsTurn } from '@/systems/grand-contest-system';
import type { RoundPhase } from './types';

/**
 * #1693 Grand Contests: enrol, publish standings, close and open contests. Runs after `economy` because a newly
 * enrolled civ's contest wealth reads the treasury the economy has just settled.
 */
export const grandContestsPhase: RoundPhase = { id: 'grand-contests', run: (state, context) => published(context.bus, processGrandContestsTurn(state)) };
