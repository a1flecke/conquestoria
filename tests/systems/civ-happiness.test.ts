import { describe, expect, it } from 'vitest';
import { getCivTotalHappiness } from '@/domain/governance/civ-happiness.queries';
import { getCivHappinessFromResources } from '@/domain/resources/resource-access.queries';
import { createContestGame, majorIds } from '../helpers/grand-contest-fixture';

describe('getCivTotalHappiness (#1693)', () => {
  it('getCivTotalHappiness = resources + feast + contest', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    const resources = getCivHappinessFromResources(state, p1!);
    expect(getCivTotalHappiness(state, p1!)).toBe(resources);

    state.civilizations[p1!] = { ...state.civilizations[p1!]!, feastUntilTurn: state.turn + 1 };
    expect(getCivTotalHappiness(state, p1!)).toBe(resources + 2);

    // Grand Exhibition champion: +2 happiness.
    state.grandContests = {
      ...state.grandContests!,
      history: { 'grand-exhibition': { lastEdition: 1, lastClosedTurn: state.turn } },
      awards: [{
        contestId: 'grand-exhibition', edition: 1, civId: p1!, medal: 'bronze', champion: true,
        awardedTurn: state.turn, halfwayTurn: state.turn + 15,
      }],
    };
    expect(getCivTotalHappiness(state, p1!)).toBe(resources + 2 + 2);
  });

  it('an ended feast adds nothing', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    state.civilizations[p1!] = { ...state.civilizations[p1!]!, feastUntilTurn: state.turn };
    expect(getCivTotalHappiness(state, p1!)).toBe(getCivHappinessFromResources(state, p1!));
  });

  it('returns 0 for eliminated civs and ignores non-finite feastUntilTurn', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    const resources = getCivHappinessFromResources(state, p1!);
    state.civilizations[p1!] = { ...state.civilizations[p1!]!, feastUntilTurn: Number.POSITIVE_INFINITY };
    expect(getCivTotalHappiness(state, p1!)).toBe(resources);

    state.civilizations[p1!] = { ...state.civilizations[p1!]!, feastUntilTurn: state.turn + 5, isEliminated: true };
    expect(getCivTotalHappiness(state, p1!)).toBe(0);
  });
});
