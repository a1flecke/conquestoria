import type { GameSettings } from '@/core/types';

/**
 * #1693: the single answer to "are Grand Contests running in this game?". Never read `settings.grandContests`
 * directly. While the contest screens are being built, an absent value reads as off, so every existing save and new
 * game plays as before.
 */
export function isGrandContestsEnabled(settings: GameSettings | undefined): boolean {
  return settings?.grandContests === 'on';
}
