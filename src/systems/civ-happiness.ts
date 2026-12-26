import type { GameState } from '@/core/types';
import { getGrandContestCivBonus } from './grand-contest-prizes';
import { getCivHappinessFromResources } from './resource-acquisition-system';

/** Beast-slayer's feast (Hunt crisis, MR3): +2 happiness while `feastUntilTurn` is ahead. */
const FEAST_HAPPINESS = 2;

/**
 * #1693: a civilization's empire-wide happiness, the one figure unrest relief reads: luxury resources, the
 * beast-slayer's feast and Grand Contest prizes. Turn processing and every panel that previews unrest call this, so
 * what a player is shown is what the turn uses.
 */
export function getCivTotalHappiness(state: GameState, civId: string): number {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return 0;
  const feasting = civ.feastUntilTurn !== undefined
    && Number.isFinite(civ.feastUntilTurn)
    && Number.isFinite(state.turn)
    && civ.feastUntilTurn > state.turn;
  return getCivHappinessFromResources(state, civId)
    + (feasting ? FEAST_HAPPINESS : 0)
    + getGrandContestCivBonus(state, civId).happiness;
}
