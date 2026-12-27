/**
 * #2310: a unit has one holder for the whole of its civilization's turn. After every step of the agenda, each unit that
 * was given an order is held by somebody that step may order, so nothing takes a soldier a plan has counted on.
 */
import { test } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { createUnitLedger, type AgendaItem } from '@/engine/ai/ai-turn-agenda';
import { AI_AGENDA } from '@/engine/ai/basic-ai';
import { EventBus } from '@/kernel/event-bus';
import { withUnit } from '@/domain/civs';
import { boardSpec, buildBoard, PROPERTY_SEED } from '../../../helpers/midgame-boards';
import { runWatchedTurn } from '../../../helpers/turn-agenda-watch';

describe('unit reservation (#2310)', () => {
  const steps = new Set<string>();

  test.prop([boardSpec()], { seed: PROPERTY_SEED, numRuns: 24 })('no step orders a unit it does not hold', spec => {
    const state = buildBoard(spec);
    const { misorders, ordered } = runWatchedTurn(state, prepareMajorCivStrategicPlan(state, 'ai-1'), new EventBus());
    for (const order of ordered) steps.add(order.split(':')[0]!);
    expect(misorders).toEqual([]);
  });

  it('those boards put the army, the plans and the idle units to work', () => {
    expect([...steps]).toEqual(expect.arrayContaining(['army', 'plans', 'idle-units']));
  });

  test.prop([boardSpec({ war: true })], { seed: PROPERTY_SEED, numRuns: 3 })('a step that takes a planned unit is caught', spec => {
    const state = buildBoard(spec);
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');
    const planned = Object.values(prepared.assignments.assignmentsByPlanId).flat()[0];
    const thief: AgendaItem = {
      name: 'thief',
      orders: ['explorer'],
      run: (now, { units }) => {
        const unit = now.units[planned ?? ''];
        if (!unit) return now;
        units.claim([unit.id], 'explorer');
        return withUnit(now, { ...unit, hasActed: true });
      },
    };
    const { misorders } = runWatchedTurn(state, prepared, new EventBus(), [thief, ...AI_AGENDA]);
    expect(misorders.filter(({ step }) => step === 'thief').map(({ unitId, holder }) => [unitId, holder]))
      .toEqual(planned ? [[planned, 'plan']] : []);
  });
});

describe('unit ledger', () => {
  it('leaves a unit with whoever claimed it first', () => {
    const units = createUnitLedger();
    expect(units.claim(['a', 'b'], 'plan')).toEqual(['a', 'b']);
    expect(units.claim(['b', 'c'], 'explorer')).toEqual(['c']);
    expect(units.holderOf('b')).toBe('plan');
    expect([...units.heldBy('plan')]).toEqual(['a', 'b']);
    expect([...units.held('plan')]).toEqual(['c']);
  });

  it('lets the army call up a plan\'s soldier, and nobody call it back', () => {
    const units = createUnitLedger();
    units.claim(['a'], 'plan');
    expect(units.claim(['a'], 'army')).toEqual(['a']);
    expect(units.claim(['a'], 'plan')).toEqual([]);
    expect(units.holderOf('a')).toBe('army');
  });
});
