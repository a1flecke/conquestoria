import type { Result } from '@/kernel/result';
import { requireIndex } from '@/kernel/record-entry';
import type { PendingEvent } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import type { ActiveGrandContest, GrandContestId } from '@/core/types/grand-contests';
import { getGrandContestEligibility } from './grand-contest-eligibility';
import { isGrandContestsEnabled } from './grand-contests-flag';
import { getShownEconomicTreasuryTargetForViewer } from './legacy-victory-presentation';
import { requireMajorCiv, withMajorCiv } from '@/domain/civs';

/**
 * #1693 Grand Contest donations. `canDonateToContest` is the one legality source (the panel, the quick-donate
 * buttons and the AI ask it); `donateToContest` re-runs it before its first write. Gold leaves the treasury at once.
 * A donation never touches `published`: rivals see it only at round end.
 */
export type DonateRefusal =
  | 'feature-off'
  | 'no-open-contest'
  | 'eliminated'
  | 'below-era'
  | 'missing-tech'
  | 'not-yet-entered'
  | 'invalid-amount'
  | 'insufficient-gold';

export type DonateWarning = 'economic-victory-threshold';

export type DonateCheck = Result<{ contestId: GrandContestId; warnings: DonateWarning[] }, DonateRefusal>;

export type DonateResult = Result<{ state: GameState; events: readonly PendingEvent[] }, DonateRefusal>;

export const GRAND_CONTEST_REFUSAL_COPY: Record<DonateRefusal, string> = {
  'feature-off': 'Grand Contests are not running in this game.',
  'no-open-contest': 'No contest is open right now.',
  eliminated: 'Only living civilizations can enter a contest.',
  'below-era': 'Your civilization must reach a later era to enter this contest.',
  'missing-tech': 'You need this contest\'s technology to enter.',
  'not-yet-entered': 'You can join at the end of this turn.',
  'invalid-amount': 'Choose a whole amount of gold above zero.',
  'insufficient-gold': 'You do not have that much gold.',
};

export const GRAND_CONTEST_WARNING_COPY: Record<DonateWarning, string> = {
  'economic-victory-threshold':
    'This gift takes your treasury below what an Economic Victory needs. You can still give it.',
};

export function getOpenGrandContest(state: GameState): ActiveGrandContest | undefined {
  return Object.values(state.grandContests?.active ?? {})[0];
}

export function canDonateToContest(state: GameState, civId: string, amount: number): DonateCheck {
  if (!isGrandContestsEnabled(state.settings)) return { ok: false, reason: 'feature-off' };
  const contest = getOpenGrandContest(state);
  if (!contest) return { ok: false, reason: 'no-open-contest' };
  const eligibility = getGrandContestEligibility(state, civId, contest.contestId);
  if (!eligibility.eligible) return { ok: false, reason: eligibility.reason };
  if (!contest.entrants[civId]) return { ok: false, reason: 'not-yet-entered' };
  if (!Number.isFinite(state.turn) || !Number.isInteger(amount) || amount <= 0) return { ok: false, reason: 'invalid-amount' };
  const civ = requireMajorCiv(state.civilizations, civId, 'canDonateToContest');
  if (!Number.isFinite(civ.gold) || amount > civ.gold) return { ok: false, reason: 'insufficient-gold' };

  const warnings: DonateWarning[] = [];
  const economicTarget = getShownEconomicTreasuryTargetForViewer(state, civId);
  if (economicTarget !== null && civ.gold - amount < economicTarget) {
    warnings.push('economic-victory-threshold');
  }
  return { ok: true, contestId: contest.contestId, warnings };
}

export function donateToContest(state: GameState, civId: string, amount: number): DonateResult {
  const check = canDonateToContest(state, civId, amount);
  if (!check.ok) return check;
  const contest = getOpenGrandContest(state)!;
  const entrant = requireIndex(contest.entrants, civId);
  const nextState: GameState = {
    ...withMajorCiv(state, civId, current => ({ ...current, gold: current.gold - amount })),
    grandContests: {
      ...state.grandContests!,
      active: {
        ...state.grandContests!.active,
        [contest.id]: {
          ...contest,
          entrants: {
            ...contest.entrants,
            [civId]: {
              ...entrant,
              donated: (Number.isFinite(entrant.donated) ? Math.max(0, entrant.donated) : 0) + amount,
              lastDonationTurn: state.turn,
            },
          },
        },
      },
    },
  };
  const events: PendingEvent[] = [{
    type: 'grand-contest:donated',
    data: { civId, contestId: contest.contestId, edition: contest.edition, amount },
  }];
  return { ok: true, state: nextState, events };
}
