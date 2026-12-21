import type { GameState } from '@/core/types';
import { captureAIUsage, usageFailures } from '../simulation/ai-action-usage';
import { runCorpusRound } from './state-corpus';

/**
 * #1934: the executor refusals one AI round from `state` meets that the AI could have foreseen from what it knew. The
 * AI decides on predicted and remembered states; an executor that refuses what it chose, for anything but a unit it
 * could not see, means it decided on the wrong one. The long-horizon matrix found 160 such refusals a campaign under
 * its 1% allowance, after 80 minutes; this asks the same question of every corpus snapshot in seconds.
 */
export function foreseeableAIRefusals(state: GameState, context: string): string[] {
  const { usage } = captureAIUsage(() => runCorpusRound(structuredClone(state)));
  return usageFailures(usage, [])
    .filter(line => line.includes('for a reason the AI could see'))
    .map(line => context + ': ' + line);
}
