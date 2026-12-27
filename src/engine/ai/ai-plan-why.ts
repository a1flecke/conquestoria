/**
 * #2310: why each plan of a civilization is the one it has: what its target is worth, the risk to the city it defends,
 * or the work already under way that a rival would have to outbid.
 */
import type { AIStrategicPlan } from '@/core/types/ai';
import { createChoiceTrace, type AIDecisionTrace } from './ai-decision-trace';
import { because, type AITerms } from './ai-decision-why';
import { objectiveTerms, targetStableKey, type AIObjectiveCandidate } from './ai-objective-scoring';
import { findPlanCandidate, primaryPlanSwitchingBonus, type AICityThreat, type AIPlanCandidate } from './ai-plan-portfolio';

export interface PlanReasons {
  readonly objectives: readonly AIObjectiveCandidate[];
  readonly candidates: readonly AIPlanCandidate[];
  readonly threats: readonly AICityThreat[];
}

function planTerms(plan: AIStrategicPlan, turn: number, { objectives, candidates, threats }: PlanReasons): AITerms {
  if (plan.objective === 'defend') {
    const threat = threats.find(({ cityId }) => plan.target.kind === 'city' && cityId === plan.target.id);
    return {
      'the city it could lose': threat?.captureRisk ?? 0,
      'the strength seen near it': threat?.hostileStrength ?? 0,
    };
  }
  const underWay: AITerms = plan.createdTurn < turn ? { 'the work already under way': primaryPlanSwitchingBonus(plan) } : {};
  const objective = objectives.find(candidate => candidate.objective === plan.objective
    && targetStableKey(candidate.target) === targetStableKey(plan.target));
  if (objective) return { ...objectiveTerms(objective), ...underWay };
  const answered = findPlanCandidate(plan, candidates);
  return { ...(answered ? { 'raiders to drive off': answered.score } : {}), ...underWay };
}

/** One trace for each plan, for the turn it is held in. */
export const tracePlans = (
  actorId: string, turn: number, plans: readonly AIStrategicPlan[], reasons: PlanReasons,
): AIDecisionTrace[] => plans.map(plan => createChoiceTrace({
  actorId, turn, decision: 'plan', id: plan.id, reasonCodes: plan.reasonCodes,
  why: because(planTerms(plan, turn, reasons), 'points'),
}));
