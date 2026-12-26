import type { ActiveGrandContest, GrandContestEntrant, GrandContestMedal } from '@/core/types/grand-contests';
import { GRAND_CONTEST_RULES } from './grand-contest-definitions';

/**
 * #1693: what a civ could afford to give over the contest window, fixed when it enrols. It is the treasury plus the
 * positive income still to come, but never less than `wealthFloorIncomeTurns` of gross income, so a civ that has
 * just spent its treasury cannot win gold with a token gift. It is never below 1, so a share is always defined.
 */
export function computeContestWealth(input: {
  treasury: number;
  projectedNetGold: number;
  grossGoldPerTurn: number;
  turnsRemaining: number;
}): number {
  const treasury = Number.isFinite(input.treasury) ? input.treasury : 0;
  const projectedNetGold = Number.isFinite(input.projectedNetGold) ? input.projectedNetGold : 0;
  const grossGoldPerTurn = Number.isFinite(input.grossGoldPerTurn) ? input.grossGoldPerTurn : 0;
  const turnsRemaining = Number.isFinite(input.turnsRemaining) ? input.turnsRemaining : 0;
  const fromTreasury = treasury + Math.max(0, projectedNetGold) * Math.max(0, turnsRemaining);
  const floor = grossGoldPerTurn * GRAND_CONTEST_RULES.wealthFloorIncomeTurns;
  return Math.max(1, Math.floor(Math.max(fromTreasury, floor)));
}

export function getContestShare(entrant: GrandContestEntrant): number {
  if (!Number.isFinite(entrant.donated) || !Number.isFinite(entrant.wealth) || entrant.wealth <= 0) return 0;
  return Math.max(0, entrant.donated) / entrant.wealth;
}

const MEDALS_HIGH_TO_LOW: readonly GrandContestMedal[] = ['gold', 'silver', 'bronze'];

export function getMedalForShare(share: number): GrandContestMedal | null {
  if (!Number.isFinite(share) || share <= 0) return null;
  return MEDALS_HIGH_TO_LOW.find(medal => share >= GRAND_CONTEST_RULES.medalShares[medal]) ?? null;
}

/**
 * The smallest whole gift that brings the entrant's share to at least `share`. Checked against the same division
 * `getContestShare` makes, so the quoted amount always earns the medal and never asks for one gold too many.
 */
export function getGoldToReachShare(entrant: GrandContestEntrant, share: number): number {
  if (!Number.isFinite(share) || share <= 0) return 0;
  if (!Number.isFinite(entrant.wealth) || entrant.wealth <= 0 || !Number.isFinite(entrant.donated)) return 0;
  const donated = Math.max(0, entrant.donated);
  const reaches = (gift: number) => (donated + gift) / entrant.wealth >= share;
  const rawNeed = Math.max(0, Math.ceil(share * entrant.wealth) - donated);
  if (!Number.isSafeInteger(rawNeed)) return Number.MAX_SAFE_INTEGER;
  let need = rawNeed;
  while (need < Number.MAX_SAFE_INTEGER && !reaches(need)) need += 1;
  while (need > 0 && reaches(need - 1)) need -= 1;
  return need;
}

export interface RankedContestEntrant {
  civId: string;
  share: number;
  medal: GrandContestMedal | null;
  champion: boolean;
}

/**
 * Highest share first. Ties: more gold given, then the earlier last gift (it reached that share first), then civ id.
 * The first entry is champion only if it holds a medal.
 */
export function rankContestEntrants(contest: ActiveGrandContest): RankedContestEntrant[] {
  const safeDonated = (entrant: GrandContestEntrant) =>
    Number.isFinite(entrant.donated) ? Math.max(0, entrant.donated) : 0;
  const safeTurn = (entrant: GrandContestEntrant) =>
    entrant.lastDonationTurn !== null && Number.isFinite(entrant.lastDonationTurn)
      ? entrant.lastDonationTurn
      : Number.MAX_SAFE_INTEGER;
  const sorted = Object.values(contest.entrants).sort((a, b) =>
    getContestShare(b) - getContestShare(a)
    || safeDonated(b) - safeDonated(a)
    || safeTurn(a) - safeTurn(b)
    || (a.civId < b.civId ? -1 : a.civId > b.civId ? 1 : 0));
  return sorted.map((entrant, index) => {
    const share = getContestShare(entrant);
    const medal = getMedalForShare(share);
    return { civId: entrant.civId, share, medal, champion: index === 0 && medal !== null };
  });
}
