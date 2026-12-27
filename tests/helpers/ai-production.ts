import { applyAIProductionWithReport, refillAIQueuesEmptiedByPurchaseWithReport } from '@/engine/ai/ai-production';
import type { GameState } from '@/core/types';

/** The state an AI production pass leaves, for a test that does not read its report. */
export const applyAIProduction = (...args: Parameters<typeof applyAIProductionWithReport>): GameState =>
  applyAIProductionWithReport(...args).state;

export const refillAIQueuesEmptiedByPurchase = (
  ...args: Parameters<typeof refillAIQueuesEmptiedByPurchaseWithReport>
): GameState => refillAIQueuesEmptiedByPurchaseWithReport(...args).state;
