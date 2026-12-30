import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { ActiveGrandContest, GrandContestEntrant } from '@/core/types';
import {
  computeContestWealth, getContestShare, getGoldToReachShare, getMedalForShare, rankContestEntrants,
} from '@/domain/victory/grand-contest-scoring.queries';

function entrant(civId: string, wealth: number, donated: number, lastDonationTurn: number | null = null): GrandContestEntrant {
  return { civId, wealth, donated, joinedTurn: 1, lastDonationTurn };
}

function contest(...entrants: GrandContestEntrant[]): ActiveGrandContest {
  return {
    id: 'grand-exhibition#1', contestId: 'grand-exhibition', edition: 1, openedTurn: 1, closesAfterTurn: 10,
    entrants: Object.fromEntries(entrants.map(e => [e.civId, e])), published: {},
  };
}

describe('Grand Contest scoring (#1693)', () => {
  it('wealth uses treasury plus positive projected income over the remaining turns', () => {
    expect(computeContestWealth({ treasury: 500, projectedNetGold: 20, grossGoldPerTurn: 10, turnsRemaining: 10 })).toBe(700);
  });

  it('wealth ignores negative projected income', () => {
    expect(computeContestWealth({ treasury: 500, projectedNetGold: -20, grossGoldPerTurn: 10, turnsRemaining: 10 })).toBe(500);
  });

  it('wealth is at least ten turns of gross income', () => {
    expect(computeContestWealth({ treasury: 0, projectedNetGold: -50, grossGoldPerTurn: 120, turnsRemaining: 10 })).toBe(1200);
  });

  it('wealth is never below 1', () => {
    expect(computeContestWealth({ treasury: 0, projectedNetGold: 0, grossGoldPerTurn: 0, turnsRemaining: 0 })).toBe(1);
  });

  it('wealth is a whole number', () => {
    expect(computeContestWealth({ treasury: 10.7, projectedNetGold: 1.5, grossGoldPerTurn: 0, turnsRemaining: 3 })).toBe(15);
  });

  it('share exactly 0.25 is silver, 0.2499 is bronze, 0.0999 is no medal', () => {
    expect(getMedalForShare(0.25)).toBe('silver');
    expect(getMedalForShare(0.2499)).toBe('bronze');
    expect(getMedalForShare(0.0999)).toBeNull();
    expect(getMedalForShare(0.5)).toBe('gold');
    expect(getContestShare(entrant('a', 400, 100))).toBe(0.25);
  });

  it('getGoldToReachShare rounds up so the resulting share reaches the medal', () => {
    const e = entrant('a', 333, 0);
    const need = getGoldToReachShare(e, 0.25);
    expect(need).toBe(84);
    expect((e.donated + need) / e.wealth).toBeGreaterThanOrEqual(0.25);
    expect(getGoldToReachShare(entrant('a', 333, 200), 0.25)).toBe(0);
  });

  it('getGoldToReachShare asks for no more than the exact amount (0.1 × 30 is 3.0000000000000004 in floating point)', () => {
    const e = entrant('a', 30, 0);
    expect(getGoldToReachShare(e, 0.1)).toBe(3);
    expect(getMedalForShare(getContestShare({ ...e, donated: 3 }))).toBe('bronze');
  });

  it('ranking breaks ties by raw gold, then earlier last donation turn, then civId', () => {
    const ranked = rankContestEntrants(contest(
      entrant('d', 1000, 300, 2), // share 0.3, less gold
      entrant('c', 2000, 600, 5), // share 0.3, more gold, later
      entrant('b', 2000, 600, 3), // share 0.3, more gold, earlier
      entrant('a', 2000, 600, 3), // identical to b: civId breaks it
      entrant('e', 1000, 50, 1),  // share 0.05
    ));
    expect(ranked.map(r => r.civId)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(ranked.map(r => r.champion)).toEqual([true, false, false, false, false]);
    expect(fixtureValue(ranked[4]).medal).toBeNull();
    expect(fixtureValue(ranked[0]).medal).toBe('silver');
  });

  it('no champion when nobody reached bronze', () => {
    const ranked = rankContestEntrants(contest(entrant('a', 1000, 50, 1), entrant('b', 1000, 0)));
    expect(ranked.some(r => r.champion)).toBe(false);
  });

  it('guards non-finite and non-positive inputs without infinite loops or NaN', () => {
    expect(computeContestWealth({ treasury: Number.NaN, projectedNetGold: Number.POSITIVE_INFINITY, grossGoldPerTurn: Number.NaN, turnsRemaining: -5 })).toBe(1);
    expect(getContestShare(entrant('a', 0, 100))).toBe(0);
    expect(getContestShare(entrant('a', 100, Number.NaN))).toBe(0);
    expect(getGoldToReachShare(entrant('a', 0, 0), 0.25)).toBe(0);
    expect(getGoldToReachShare(entrant('a', 100, Number.NaN), 0.25)).toBe(0);
    expect(getGoldToReachShare(entrant('a', 100, 0), Number.NaN)).toBe(0);
    expect(getGoldToReachShare(entrant('a', 100, 0), -0.1)).toBe(0);
    expect(getGoldToReachShare(entrant('a', 1e16, 0), 1e6)).toBe(Number.MAX_SAFE_INTEGER);
    expect(getMedalForShare(Number.POSITIVE_INFINITY)).toBeNull();
    expect(getMedalForShare(Number.NaN)).toBeNull();

    const ranked = rankContestEntrants(contest(
      entrant('b', 1000, Number.NaN),
      entrant('a', 1000, 0),
    ));
    expect(ranked.map(r => r.civId)).toEqual(['a', 'b']);
  });
});
