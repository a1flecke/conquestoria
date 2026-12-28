import { describe, expect, it } from 'vitest';
import type { UnitType } from '@/core/types';
import { applyAIProductionWithReport } from '@/engine/ai/ai-production';
import { forceEnvelope, isForceEnvelopeFull, retireSurplusUnits } from '@/engine/ai/ai-force-lifecycle';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { getCivDefinition } from '@/domain/civs/civ-definitions.catalog';
import { techsThrough } from '../../helpers/midgame-boards';
import { at, piece, scene, type Piece } from './puzzles/puzzle-harness';

const PERSONALITY = getCivDefinition('rome')!.personality;

/** ai-1 at war with the player, holding one city and `count` idle warriors in the field. */
function wartimeArmy(count: number, extra: readonly Piece[] = []) {
  return scene({
    turn: 40, player: { cities: [at(1, 1)], atWarWith: ['ai-1'] }, ai: { cities: [at(8, 8)] },
    pieces: [
      ...Array.from({ length: count }, (_, i) => piece(`idle-${i}`, 'warrior', 'ai-1', at(3 + (i % 7), 6 + Math.floor(i / 7)))),
      ...extra,
    ],
  });
}
const NO_PLANS = (state: ReturnType<typeof scene>) => {
  const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');
  return {
    portfolio: { ...prepared.portfolio, primaryPlan: null, secondaryPlans: undefined, defensePlansByCityId: {}, upgradeRoutesByUnitId: {} },
    assignments: { assignmentsByPlanId: {}, recoveryUnitIds: [] },
  };
};

describe('the force envelope (#2309)', () => {
  it.each([1, 2, 5, 9])('allows %i cities a larger army in a war, and stays below the excess bar', cityCount => {
    const peace = forceEnvelope({ cityCount, fighting: false, strained: false });
    const war = forceEnvelope({ cityCount, fighting: true, strained: false });
    expect(peace).toBe(5 * cityCount + 4);
    expect(war).toBeGreaterThan(peace);
    expect(war).toBeLessThan(6 * cityCount + 6);
  });

  it('allows a civilization that cannot pay its army no more for being at war', () => {
    expect(forceEnvelope({ cityCount: 3, fighting: true, strained: true }))
      .toBe(forceEnvelope({ cityCount: 3, fighting: false, strained: false }));
  });

  it('is full at war once the army is complete, and not one unit earlier', () => {
    const limit = forceEnvelope({ cityCount: 1, fighting: true, strained: false });
    expect(isForceEnvelopeFull(wartimeArmy(limit - 1), 'ai-1')).toBe(false);
    expect(isForceEnvelopeFull(wartimeArmy(limit), 'ai-1')).toBe(true);
  });

  it('counts a unit in training', () => {
    const limit = forceEnvelope({ cityCount: 1, fighting: true, strained: false });
    const state = wartimeArmy(limit - 1);
    const city = Object.values(state.cities).find(candidate => candidate.owner === 'ai-1')!;
    state.cities[city.id] = { ...city, productionQueue: ['warrior'] };
    expect(isForceEnvelopeFull(state, 'ai-1')).toBe(true);
  });

  it('counts no Great General: they are earned, so they take no soldier\'s place (#2310)', () => {
    const limit = forceEnvelope({ cityCount: 1, fighting: true, strained: false });
    const generals = Array.from({ length: 6 }, (_, i): Piece => piece(`general-${i}`, 'great_general', 'ai-1', at(8, 8)));
    expect(isForceEnvelopeFull(wartimeArmy(limit - 1, generals), 'ai-1')).toBe(false);
    expect(isForceEnvelopeFull(wartimeArmy(limit, generals), 'ai-1')).toBe(true);
    const complete = wartimeArmy(limit, generals);
    expect(retireSurplusUnits(complete, 'ai-1', NO_PLANS(complete))).toBe(complete);
  });

  it('never limits a human civilization', () => {
    const state = wartimeArmy(24);
    state.civilizations['ai-1'] = { ...state.civilizations['ai-1']!, isHuman: true };
    expect(isForceEnvelopeFull(state, 'ai-1')).toBe(false);
    expect(retireSurplusUnits(state, 'ai-1', NO_PLANS(state))).toBe(state);
  });
});

describe('retirement in a war (#2309)', () => {
  it('retires two units a turn that nobody had a use for', () => {
    const state = wartimeArmy(20);
    expect(retireSurplusUnits(state, 'ai-1', NO_PLANS(state)).civilizations['ai-1']!.units).toHaveLength(18);
  });

  it('keeps every unit that marched or fought this turn', () => {
    const state = wartimeArmy(20);
    for (const [id, unit] of Object.entries(state.units)) {
      if (unit.owner === 'ai-1') state.units[id] = { ...unit, movementPointsLeft: 0 };
    }
    expect(retireSurplusUnits(state, 'ai-1', NO_PLANS(state))).toBe(state);
  });

  it('keeps the soldier that holds the city', () => {
    let state = wartimeArmy(20, [piece('guard', 'warrior', 'ai-1', at(8, 8))]);
    for (let turn = 0; turn < 10; turn++) {
      state = retireSurplusUnits(state, 'ai-1', NO_PLANS(state)) as typeof state;
    }
    expect(state.units['guard']).toBeDefined();
    expect(state.civilizations['ai-1']!.units).toHaveLength(forceEnvelope({ cityCount: 1, fighting: true, strained: false }));
  });
});

describe('a defender put first in the queue (#2309)', () => {
  const besieged = (guard: UnitType | null, head = 'library', progress = 0, techs: string[] = ['writing']) => {
    const state = scene({
      player: { cities: [at(1, 1)], atWarWith: ['ai-1'] }, ai: { cities: [at(7, 5)], techs },
      pieces: [piece('foe', 'swordsman', 'player', at(5, 5)), ...(guard ? [piece('guard', guard, 'ai-1', at(7, 5))] : [])],
    });
    const city = Object.values(state.cities).find(candidate => candidate.owner === 'ai-1')!;
    state.cities[city.id] = { ...city, productionQueue: [head], productionProgress: progress };
    const { forceDemands } = prepareMajorCivStrategicPlan(state, 'ai-1');
    const { state: after, report } = applyAIProductionWithReport(state, 'ai-1', forceDemands, PERSONALITY);
    return { queue: after.cities[city.id]!.productionQueue, report };
  };

  it('keeps the interrupted building behind the defender', () => {
    const { queue, report } = besieged(null);
    expect(queue).toEqual([expect.not.stringMatching('library'), 'library']);
    expect(report.enqueued).toEqual([expect.objectContaining({ trigger: 'urgent-defense', itemId: queue[0] })]);
  });

  it('leaves the queue alone when a soldier stands in the city', () => {
    expect(besieged('pikeman').queue).toEqual(['library']);
  });

  it('lets a building through that is finished this turn', () => {
    expect(besieged(null, 'library', 10_000).queue).toEqual(['library']);
  });

  it('does not drop its work for a defender that would come far too late', () => {
    expect(besieged(null, 'library', 0, techsThrough(3)).queue).toEqual(['library']);
  });

  it('does not interrupt a defender already in training', () => {
    expect(besieged(null, 'warrior').queue).toEqual(['warrior']);
  });
});
