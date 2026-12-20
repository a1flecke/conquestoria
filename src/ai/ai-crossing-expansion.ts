import type { AIStrategicPlan } from '@/core/types/ai';
import { scoreObjectiveCandidate, type AIObjectiveCandidate } from './ai-objective-scoring';
import { findPlanCandidate, primaryPlanSwitchingBonus, type AIPlanCandidate } from './ai-plan-portfolio';

/**
 * #1934: would the plan holding the one primary slot keep it against this round's expansion across water, even once
 * that expansion had its settler? A site across water needs a transport, which only the primary plan staffs, so a
 * settler trained for it waits until the expansion wins the slot. The player's seat in lh-standard-medium trained one
 * while a capture held the slot at about three times the expansion's score; it waited in its capital for 150 rounds.
 *
 * A site the settler can walk to is never outranked: side settlement (`sideSettlementSite`) uses it whatever holds
 * the slot. A held plan with no candidate this round keeps the slot without one (a consolidating capture).
 */
export function crossingExpansionOutranked(
  expand: AIObjectiveCandidate | undefined,
  primaryPlan: AIStrategicPlan | null,
  planCandidates: readonly AIPlanCandidate[],
): boolean {
  if (!expand?.crossing || !primaryPlan || primaryPlan.objective === 'expand') return false;
  const held = findPlanCandidate(primaryPlan, planCandidates);
  if (!held) return true;
  return scoreObjectiveCandidate(expand) <= held.score + primaryPlanSwitchingBonus(primaryPlan);
}
