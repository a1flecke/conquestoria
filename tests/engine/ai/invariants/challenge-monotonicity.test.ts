/** #2301: on the same board, a harder challenge never plays worse and an easier one is never more ruthless. */
import { fc, test } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { processMajorCivStrategicTurn } from '@/engine/ai/ai-major-turn';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { chooseUnitTacticalAction, rankUnitTacticalActions, type AITacticalContext } from '@/engine/ai/ai-tactics';
import type { OpponentChallenge } from '@/core/types/ai';
import type { WorkingState } from '@/core/working-state';
import { EventBus } from '@/kernel/event-bus';
import { boardSpec, buildBoard, PROPERTY_SEED } from '../../../helpers/midgame-boards';
import { owned } from '../../../helpers/owned-state';

const HOSTILE = ['attack', 'bombard-city', 'capture-city', 'embarked-attack', 'air-strike'];

/** The tactical question each of `ai-1`'s units is asked about the civ's own main plan. */
function contextOf(state: WorkingState): AITacticalContext | null {
  const plan = prepareMajorCivStrategicPlan(state, 'ai-1').portfolio.primaryPlan;
  if (!plan) return null;
  const units = state.civilizations['ai-1']!.units;
  return { state, actorId: 'ai-1', plan, assignedUnitIds: units, allowOffensiveActions: true };
}

describe('challenge monotonicity (#2301)', () => {
  test.prop([boardSpec({ war: true, maxUnits: 10 }), fc.integer({ min: 6, max: 90 })], { seed: PROPERTY_SEED, numRuns: 6 })(
    'veteran never picks a weaker tactical action than standard', (spec, turn) => {
      const boardAt = (challenge: OpponentChallenge) => Object.assign(buildBoard(spec, challenge), { turn });
      const standard = contextOf(boardAt('standard'));
      const veteran = contextOf(boardAt('veteran'));
      fc.pre(standard !== null && veteran !== null);

      for (const unitId of standard!.assignedUnitIds) {
        // Both choices are scored by one ruler: standard's own ranking of this unit's actions.
        const ranked = rankUnitTacticalActions(standard!, unitId);
        const score = (context: AITacticalContext) => {
          const chosen = JSON.stringify(chooseUnitTacticalAction(context, unitId));
          return ranked.find(candidate => JSON.stringify(candidate.action) === chosen)?.score;
        };
        const byVeteran = score({ ...veteran!, plan: standard!.plan });
        if (byVeteran !== undefined) expect(byVeteran).toBeGreaterThanOrEqual(score(standard!)!);
      }
    },
  );

  test.prop([boardSpec({ war: false, maxUnits: 10 })], { seed: PROPERTY_SEED, numRuns: 5 })(
    'at peace, explorer is never more aggressive than standard', spec => {
      const hostileActions = (challenge: OpponentChallenge) => {
        const state = buildBoard(spec, challenge);
        const turn = processMajorCivStrategicTurn(state, prepareMajorCivStrategicPlan(state, 'ai-1'), new EventBus());
        return turn.actions.filter(action => HOSTILE.includes(action.kind)
          && !('targetUnitId' in action && state.units[action.targetUnitId]?.owner === 'barbarian')).length;
      };

      expect(hostileActions('explorer')).toBeLessThanOrEqual(hostileActions('standard'));
    },
  );

  test.prop([boardSpec({ war: true, maxUnits: 10 }), fc.integer({ min: 10, max: 100 })], { seed: PROPERTY_SEED, numRuns: 6 })(
    'explorer falls back from a fight at least as readily as standard', (spec, health) => {
      const wounded = (challenge: OpponentChallenge) => {
        const state = buildBoard(spec, challenge);
        for (const unit of Object.values(owned(state, 'units'))) unit.health = health;
        return contextOf(state);
      };
      const standard = wounded('standard');
      const explorer = wounded('explorer');
      fc.pre(standard !== null && explorer !== null);

      for (const unitId of standard!.assignedUnitIds) {
        if (rankUnitTacticalActions(standard!, unitId)[0]?.action.kind !== 'withdraw') continue;
        expect(rankUnitTacticalActions({ ...explorer!, plan: standard!.plan }, unitId)[0]?.action.kind).toBe('withdraw');
      }
    },
  );
});
