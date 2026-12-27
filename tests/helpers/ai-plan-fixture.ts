import type {
  AIObjectiveTarget, AIStrategicObjective, AIStrategicPlan, AIStrategicPlanDetails, AITarget,
} from '@/core/types/ai';
import { isObjectiveTarget } from '@/domain/civs/ai-objective-target.queries';

/** What a plan fixture may override. The objective and target are checked together by `aimAt`, not field by field. */
export type PlanOverrides<Details = AIStrategicPlanDetails> = Partial<Details> & {
  objective?: AIStrategicObjective;
  target?: AITarget;
};

/** The objective a fixture gives a target when it names none. */
const DEFAULT_OBJECTIVE: Readonly<Record<AITarget['kind'], AIStrategicObjective>> = {
  city: 'capture',
  unit: 'repel',
  camp: 'repel',
  resource: 'secure-resource',
  region: 'expand',
};

/**
 * #2299: joins an objective and a target a fixture chose apart. A pair no plan can hold throws, so a fixture cannot
 * test a plan the game can never have.
 */
export function aimAt(target: AITarget, objective: AIStrategicObjective = DEFAULT_OBJECTIVE[target.kind]): AIObjectiveTarget {
  const aim = { objective, target };
  if (!isObjectiveTarget(aim)) throw new Error(`No plan can ${objective} a ${target.kind}`);
  return aim;
}

/** A plan built through a general fixture, as the defense plan its test means it to be. */
export function defensePlan<P extends AIStrategicPlan>(plan: P): P & AIStrategicPlan<'defend'> {
  const isDefense = (value: P): value is P & AIStrategicPlan<'defend'> => value.objective === 'defend';
  if (!isDefense(plan)) throw new Error(`${plan.id} is a ${plan.objective} plan, not a defense`);
  return plan;
}
