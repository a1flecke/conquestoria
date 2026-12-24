import { describe, expect, it } from 'vitest';
import {
  DEFENSE_OVERFLOW_SOURCE_PREFIX, DOMINATION_THREAT_SOURCE_PREFIX, PLAN_AGNOSTIC_DEMAND_SOURCE_IDS,
} from '@/ai/ai-demand-seeds';
import { canMeetProductionDemand } from '@/ai/ai-production';
import { createNewGame } from '@/core/game-state';
import { TRAINABLE_UNITS } from '@/systems/city-unit-catalog';
import { getAIStrategicRoles } from '@/systems/unit-strategic-roles';
import type { AIForceDemand } from '@/ai/ai-unit-assignment';
import type { GameState } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { missingOrderBoards, ORDER_BOARDS } from '../helpers/ai-order-boards';
import { fillStandingOrder, unfillableOrders } from '../helpers/corpus-ai-orders';
import { fillUntilSatisfied, giveUnit, unmetOrders } from '../helpers/ai-order-fulfilment';

describe('filling a unit order and planning again (#1934)', () => {
  const order = (missing: number) => ({
    role: 'worker' as const, desired: 1, assigned: 0, missing, priority: 40, sourcePlanIds: ['stub'],
  });
  const units = (state: GameState) => state.civilizations['ai-1']!.units.length;
  const game = () => createNewGame(undefined, 'order-helper', 'small');
  const giveWorker = (state: WorkingState) => {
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

describe('every standing unit order stops once it is filled (#1934)', () => {
  const sources = [
    ...PLAN_AGNOSTIC_DEMAND_SOURCE_IDS, DEFENSE_OVERFLOW_SOURCE_PREFIX, DOMINATION_THREAT_SOURCE_PREFIX,
  ];

  it('has a board or an issue for every source', () => {
    expect(missingOrderBoards(sources)).toEqual([]);
    expect(missingOrderBoards([...sources, 'new-source'])).toEqual(['new-source']);
    expect(ORDER_BOARDS.map(board => board.source).filter(source => !sources.includes(source))).toEqual([]);
  });

  it.each(ORDER_BOARDS)('$source', board => {
    const result = fillUntilSatisfied(board.build(), 'ai-1', board.source, board.fill, board.maxFills);

    expect(result.asked, 'the board no longer triggers its order').toBe(true);
    expect(result.stillAsking, `still ordering after ${board.maxFills} units`).toEqual([]);
  });
});

describe('every unit production may train for an order satisfies it (#1934)', () => {
  // Overflow is left out because this fills one city, and spies because an operative needs more than its unit.
  const boards = ORDER_BOARDS.filter(board =>
    board.source !== DEFENSE_OVERFLOW_SOURCE_PREFIX && board.source !== 'espionage-procurement');

  it.each(boards)('$source', board => {
    const state = board.build();
    const civ = state.civilizations['ai-1']!;
    const order = unmetOrders(state, 'ai-1', board.source)[0]!;
    const cityId = civ.cities[0] ?? 'none';
    const position = state.cities[cityId]?.position ?? state.units[civ.units[0]!]!.position;
    const accepted = TRAINABLE_UNITS.map(({ type }) => type)
      .filter(type => canMeetProductionDemand(order, cityId, type, getAIStrategicRoles(type), true));

    expect(accepted).not.toEqual([]);
    expect(accepted.filter(type => fillUntilSatisfied(
      state, 'ai-1', board.source, current => { giveUnit(current, 'ai-1', type, position); }, board.maxFills,
    ).stillAsking.length > 0)).toEqual([]);
  });
});

describe('the sweep for orders that never stop (#1934)', () => {
  it.each(['espionage-procurement', 'naval-reconnaissance', 'naval-crisis-readiness'])('fills %s with something that satisfies it', source => {
    const board = ORDER_BOARDS.find(entry => entry.source === source)!;
    const fill = (state: WorkingState, order: AIForceDemand) => fillStandingOrder(state, 'ai-1', order);

    expect(fillUntilSatisfied(board.build(), 'ai-1', source, fill, 8).stillAsking).toEqual([]);
  });

  it('skips a civ with no city', () => {
    expect(unfillableOrders(createNewGame(undefined, 'order-sweep', 'small'), 'start')).toEqual({ failures: [], reported: [] });
  });
});
