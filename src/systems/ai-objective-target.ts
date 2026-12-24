import type { AIObjectiveTarget, AIObjectiveTargetKinds, AIStrategicObjective, AITarget } from '@/core/types/ai';

/** The runtime form of `AIObjectiveTargetKinds`: a pair missing here, or one that type does not allow, fails to compile. */
const AI_OBJECTIVE_TARGET_KINDS: {
  readonly [O in AIStrategicObjective]: Readonly<Record<AIObjectiveTargetKinds[O], true>>;
} = {
  defend: { city: true, unit: true, region: true },
  recover: { city: true, region: true },
  expand: { region: true },
  'secure-resource': { resource: true },
  raid: { city: true, unit: true, resource: true },
  blockade: { city: true, unit: true },
  repel: { unit: true, camp: true },
  capture: { city: true },
  'support-ally': { city: true, unit: true },
};

function isStrategicObjective(value: unknown): value is AIStrategicObjective {
  return typeof value === 'string' && Object.hasOwn(AI_OBJECTIVE_TARGET_KINDS, value);
}

/** Whether `value` names a known objective whose (already validated) target is of a kind it may aim at (#2299). */
export function isObjectiveTarget<T extends { readonly objective?: unknown; readonly target: AITarget }>(
  value: T,
): value is T & AIObjectiveTarget {
  return isStrategicObjective(value.objective)
    && Object.hasOwn(AI_OBJECTIVE_TARGET_KINDS[value.objective], value.target.kind);
}

/** The objective and its own copy of the target, still known to belong together (reading the two apart loses that). */
export function copyObjectiveTarget<O extends AIStrategicObjective>(source: AIObjectiveTarget<O>): AIObjectiveTarget<O> {
  return { objective: source.objective, target: structuredClone(source.target) };
}
