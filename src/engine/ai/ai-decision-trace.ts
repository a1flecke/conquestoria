import type { AIStrategicRole, DemandShortfall } from '@/core/types/ai';
import { explain, type AIDecisionWhy, type AITerms } from './ai-decision-why';
import { demandSourceKeys } from './ai-demand-sources';

export interface AIDecisionTrace {
  actorId: string;
  turn: number;
  decision: 'objective' | 'plan' | 'tactical' | 'diplomacy' | 'production' | 'research' | 'intent';
  selectedId: string | null;
  candidates: Array<{
    id: string;
    score: number;
    eligible: boolean;
    reasonCodes: readonly string[];
  }>;
  /** The reason for the choice (#2310). `null` only where nothing was chosen. */
  why: AIDecisionWhy | null;
}

/**
 * Why the AI chose to build a unit (#1934 shift-left): the demand it fills, with what each of its sources lacked, or
 * `faith-spread` for a missionary, which no demand asks for.
 */
export type AIUnitOrderCause =
  | { readonly kind: 'demand'; readonly shortfallBySource: readonly DemandShortfall[] }
  | { readonly kind: 'faith-spread' };

/** The cause as trace strings: every source of the demand by key. */
export function orderCauseKeys(cause: AIUnitOrderCause | undefined): string[] {
  if (!cause) return [];
  return cause.kind === 'demand' ? demandSourceKeys(cause) : ['faith-missionary-spread'];
}

export type AIProductionAttributionTrigger = 'empty-queue' | 'purchase-refill' | 'waiting-replacement' | 'urgent-defense';

export interface AIEnqueuedProductionAttribution {
  readonly cityId: string;
  readonly itemId: string;
  readonly kind: 'unit' | 'building';
  readonly fulfilledRole?: AIStrategicRole;
  /** Set for every unit; a building is chosen on its own worth. */
  readonly cause?: AIUnitOrderCause;
  readonly score: number;
  readonly why: AIDecisionWhy;
  readonly trigger: AIProductionAttributionTrigger;
}

export function toProductionAttribution(
  cityId: string,
  candidate: {
    readonly itemId: string;
    readonly kind: 'unit' | 'building';
    readonly fulfilledRole?: AIStrategicRole;
    readonly cause?: AIUnitOrderCause;
    readonly score: number;
    readonly terms: AITerms;
  },
  trigger: AIProductionAttributionTrigger,
): AIEnqueuedProductionAttribution {
  return {
    cityId,
    itemId: candidate.itemId,
    kind: candidate.kind,
    ...(candidate.fulfilledRole ? { fulfilledRole: candidate.fulfilledRole } : {}),
    ...(candidate.cause ? { cause: candidate.cause } : {}),
    score: candidate.score,
    why: explain(candidate.score, 'points', candidate.terms),
    trigger,
  };
}

/** The trace of a choice made by itself: one thing, and why it was done. */
export function createChoiceTrace(
  { actorId, turn, decision, id, why, reasonCodes = [] }:
  Pick<AIDecisionTrace, 'actorId' | 'turn' | 'decision'> & {
    readonly id: string; readonly why: AIDecisionWhy; readonly reasonCodes?: readonly string[];
  },
): AIDecisionTrace {
  return { actorId, turn, decision, selectedId: id, why, candidates: [{ id, score: why.gain, eligible: true, reasonCodes }] };
}

/** One trace for each thing put in a queue, with every source of the demand it fills. */
export function createProductionTraces(
  actorId: string,
  turn: number,
  enqueued: readonly AIEnqueuedProductionAttribution[],
): AIDecisionTrace[] {
  return enqueued.map(entry => createChoiceTrace({
    actorId, turn, decision: 'production', id: `${entry.cityId}:${entry.itemId}`, why: entry.why,
    reasonCodes: [
      entry.trigger,
      ...(entry.fulfilledRole ? [`role:${entry.fulfilledRole}`] : []),
      ...orderCauseKeys(entry.cause),
    ],
  }));
}

export function createAIDecisionTrace(trace: AIDecisionTrace): AIDecisionTrace {
  const sorted = trace.candidates
    .map(candidate => ({
      ...candidate,
      reasonCodes: [...candidate.reasonCodes],
    }))
    .sort((left, right) =>
      right.score - left.score || left.id.localeCompare(right.id));
  // shortlist-cut: membership: the selected candidate is put back if it fell outside the twelve kept
  let candidates = sorted.slice(0, 12);
  const selected = trace.selectedId
    ? sorted.find(candidate => candidate.id === trace.selectedId)
    : undefined;
  if (selected && !candidates.some(candidate => candidate.id === selected.id)) {
    candidates = [...candidates.slice(0, 11), selected]
      .sort((left, right) =>
        right.score - left.score || left.id.localeCompare(right.id));
  }
  return {
    actorId: trace.actorId,
    turn: trace.turn,
    decision: trace.decision,
    selectedId: trace.selectedId,
    candidates,
    why: trace.why,
  };
}
