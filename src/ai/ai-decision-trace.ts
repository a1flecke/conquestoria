import type { AIStrategicRole } from '@/core/types/ai';

export interface AIDecisionTrace {
  actorId: string;
  turn: number;
  decision: 'objective' | 'tactical' | 'production' | 'research' | 'intent';
  selectedId: string | null;
  candidates: Array<{
    id: string;
    score: number;
    eligible: boolean;
    reasonCodes: readonly string[];
  }>;
}

export type AIProductionAttributionTrigger = 'empty-queue' | 'purchase-refill' | 'waiting-replacement';

export interface AIEnqueuedProductionAttribution {
  readonly cityId: string;
  readonly itemId: string;
  readonly kind: 'unit' | 'building';
  readonly fulfilledRole?: AIStrategicRole;
  readonly demandSourceIds: readonly string[];
  readonly score: number;
  readonly trigger: AIProductionAttributionTrigger;
}

export function toProductionAttribution(
  cityId: string,
  candidate: {
    readonly itemId: string;
    readonly kind: 'unit' | 'building';
    readonly fulfilledRole?: AIStrategicRole;
    readonly demandSourceIds?: readonly string[];
    readonly score: number;
  },
  trigger: AIProductionAttributionTrigger,
): AIEnqueuedProductionAttribution {
  return {
    cityId,
    itemId: candidate.itemId,
    kind: candidate.kind,
    ...(candidate.fulfilledRole ? { fulfilledRole: candidate.fulfilledRole } : {}),
    demandSourceIds: candidate.demandSourceIds ? [...candidate.demandSourceIds] : [],
    score: candidate.score,
    trigger,
  };
}

export function createAIProductionAttributionTrace(
  actorId: string,
  turn: number,
  enqueued: readonly AIEnqueuedProductionAttribution[],
): AIDecisionTrace {
  const candidates = enqueued.map(entry => ({
    id: `${entry.cityId}:${entry.itemId}`,
    score: entry.score,
    eligible: true,
    reasonCodes: [
      entry.trigger,
      ...(entry.fulfilledRole ? [`role:${entry.fulfilledRole}`] : []),
      ...entry.demandSourceIds,
    ],
  }));
  const top = [...candidates].sort((left, right) =>
    right.score - left.score || left.id.localeCompare(right.id))[0];
  return createAIDecisionTrace({
    actorId,
    turn,
    decision: 'production',
    selectedId: top?.id ?? null,
    candidates,
  });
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
  };
}
