import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/core/game-state';
import type { GameState } from '@/core/types';
import { fillUntilSatisfied, giveUnit } from '../helpers/ai-order-fulfilment';

describe('filling a unit order and planning again (#1934)', () => {
  const order = (missing: number) => ({
    role: 'worker' as const, desired: 1, assigned: 0, missing, priority: 40, sourcePlanIds: ['stub'],
  });
  const units = (state: GameState) => state.civilizations['ai-1']!.units.length;
  const game = () => createNewGame(undefined, 'order-helper', 'small');
  const giveWorker = (state: GameState) => {
    giveUnit(state, 'ai-1', 'worker', state.units[state.civilizations['ai-1']!.units[0]!]!.position);
  };

  it('reports how many units satisfied the order, and leaves the given state alone', () => {
    const state = game();
    const start = units(state);
    const plan = (current: GameState) => ({ forceDemands: [order(Math.max(0, start + 2 - units(current)))] });

    expect(fillUntilSatisfied(state, 'ai-1', 'stub', giveWorker, 3, plan))
      .toEqual({ asked: true, stoppedAfter: 2, stillAsking: [] });
    expect(units(state)).toBe(start);
  });

  it('flags an order that ignores what the civ owns', () => {
    const result = fillUntilSatisfied(game(), 'ai-1', 'stub', giveWorker, 3, () => ({ forceDemands: [order(1)] }));

    expect(result.stoppedAfter).toBeNull();
    expect(result.stillAsking).toHaveLength(1);
  });

  it('says so when the order was never asked for', () => {
    expect(fillUntilSatisfied(game(), 'ai-1', 'stub', giveWorker, 3, () => ({ forceDemands: [] })))
      .toEqual({ asked: false, stoppedAfter: null, stillAsking: [] });
  });
});
