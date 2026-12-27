import type { WorkingState } from '@/core/working-state';
import { describe, expect, it } from 'vitest';
import {
  routeGrandContestClosed,
  routeGrandContestClosingSoon,
  routeGrandContestOpened,
  routeGrandContestPrizeFaded,
} from '@/application/notification-routes/world-routes';
import type { NotificationSink } from '@/application/notification-routes/notification-sink';
import { createContestGame, giveCapital, majorIds } from '../../helpers/grand-contest-fixture';

// #1693: Grand Contest notifications. Recipient rule: every living major civilization; a champion is named only to a
// seat that has met it.

function sinkCalls() {
  const calls: Array<{ civId: string; message: string; type: string }> = [];
  const sink: NotificationSink = (civId, message, type) => { calls.push({ civId, message, type }); };
  return { sink, calls };
}

function setMet(state: WorkingState, a: string, b: string, met: boolean): void {
  for (const [x, y] of [[a, b], [b, a]] as const) {
    const civ = state.civilizations[x]!;
    const known = (civ.knownCivilizations ?? []).filter(id => id !== y);
    state.civilizations[x] = { ...civ, knownCivilizations: met ? [...known, y] : known };
  }
}

describe('Grand Contest notifications (#1693)', () => {
  it('opened notifies every living major once', () => {
    const state = createContestGame();
    const [p1, p2, p3] = majorIds(state);
    state.civilizations[p3!] = { ...state.civilizations[p3!]!, isEliminated: true };
    const { sink, calls } = sinkCalls();
    routeGrandContestOpened(state, { contestId: 'grand-exhibition', edition: 1, closesAfterTurn: state.turn + 10 }, sink);
    expect(calls.map(c => c.civId).sort()).toEqual([p1, p2].sort());
    for (const call of calls) {
      expect(call.message).toBe('The Grand Exhibition has begun! Give gold over the next 10 turns to win medals.');
      expect(call.type).toBe('info');
    }
  });

  it('closing soon tells every living major the turns left', () => {
    const state = createContestGame();
    const { sink, calls } = sinkCalls();
    routeGrandContestClosingSoon(state, { contestId: 'harvest-fair', edition: 2, turnsLeft: 3 }, sink);
    expect(calls).toHaveLength(majorIds(state).length);
    expect(new Set(calls.map(c => c.message))).toEqual(new Set(['3 turns left in the World Harvest Fair.']));
  });

  it('closed tells each civ its own result', () => {
    const state = createContestGame();
    const [p1, p2, p3] = majorIds(state);
    const capitalId = giveCapital(state, p1!);
    setMet(state, p3!, p1!, true);
    const { sink, calls } = sinkCalls();
    routeGrandContestClosed(state, {
      contestId: 'grand-exhibition', edition: 1,
      results: [
        { civId: p1!, medal: 'gold', champion: true, landmarkCityId: capitalId },
        { civId: p2!, medal: 'silver', champion: false },
      ],
    }, sink);
    const byCiv = Object.fromEntries(calls.map(c => [c.civId, c]));
    expect(calls).toHaveLength(3);
    expect(byCiv[p1!]).toEqual({
      civId: p1, type: 'success',
      message: `You won the Grand Exhibition! A trophy now stands in ${state.cities[capitalId]!.name}.`,
    });
    expect(byCiv[p2!]).toEqual({ civId: p2, type: 'success', message: 'You earned Silver in the Grand Exhibition.' });
    expect(byCiv[p3!]).toEqual({ civId: p3, type: 'info', message: `${state.civilizations[p1!]!.name} won the Grand Exhibition.` });
  });

  it('a rival champion unmet by the viewer is not named, not even as a placeholder', () => {
    const state = createContestGame();
    const [p1, , p3] = majorIds(state);
    setMet(state, p3!, p1!, false);
    const { sink, calls } = sinkCalls();
    routeGrandContestClosed(state, {
      contestId: 'grand-exhibition', edition: 1, results: [{ civId: p1!, medal: 'bronze', champion: true }],
    }, sink);
    expect(calls.find(c => c.civId === p3)!.message).toBe('A civilization you have not yet met won the Grand Exhibition.');
    // A champion with no capital has no trophy to point at.
    expect(calls.find(c => c.civId === p1)!.message).toBe('You won the Grand Exhibition!');
  });

  it('a contest with no medals is reported as ending without a champion', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    const { sink, calls } = sinkCalls();
    routeGrandContestClosed(state, {
      contestId: 'grand-exhibition', edition: 1, results: [{ civId: p1!, medal: null, champion: false }],
    }, sink);
    expect(new Set(calls.map(c => c.message))).toEqual(new Set(['The Grand Exhibition ended without a champion.']));
  });
});

// #2045: a fading prize is the winner's own news. Recipient rule: the award's civilization only, while it is alive.
describe('Grand Contest prize fade notifications (#2045)', () => {
  it('tells only the winner when its prize drops to half, and when it ends', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    const { sink, calls } = sinkCalls();
    routeGrandContestPrizeFaded(state, { civId: p1!, contestId: 'grand-exhibition', edition: 2, strength: 0.5 }, sink);
    routeGrandContestPrizeFaded(state, { civId: p1!, contestId: 'grand-exhibition', edition: 2, strength: 0 }, sink);
    expect(calls).toEqual([
      { civId: p1, type: 'info', message: '🎡 Your prizes from the Grand Exhibition (2nd edition) are now at half strength, until the next Grand Exhibition opens.' },
      { civId: p1, type: 'info', message: '🎡 The next Grand Exhibition has opened, so your prizes from the Grand Exhibition (2nd edition) have ended. Win them back!' },
    ]);
  });

  it('an eliminated winner is told nothing', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    state.civilizations[p1!] = { ...state.civilizations[p1!]!, isEliminated: true };
    const { sink, calls } = sinkCalls();
    routeGrandContestPrizeFaded(state, { civId: p1!, contestId: 'grand-exhibition', edition: 1, strength: 0 }, sink);
    expect(calls).toEqual([]);
  });
});
