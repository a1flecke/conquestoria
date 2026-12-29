import { sanitizeResearchQueue, startResearch, type TechState } from '@/domain/research';
import { moveQueuedId, removeQueuedId } from './queue-order.queries';
import { canMoveQueuedResearch, getQueueableResearchIds } from './research-queue.queries';

const MAX_RESEARCH_QUEUE_ITEMS = 3;

export function enqueueResearch(state: TechState, techId: string): TechState {
  if (state.completed.includes(techId) || state.currentResearch === techId || state.researchQueue.includes(techId)) {
    return state;
  }

  if (!getQueueableResearchIds(state).has(techId)) {
    return state;
  }

  if (!state.currentResearch) {
    return startResearch(state, techId);
  }

  if (state.researchQueue.length >= MAX_RESEARCH_QUEUE_ITEMS) {
    throw new Error('Queue limit reached');
  }

  return {
    ...state,
    researchQueue: [...state.researchQueue, techId],
  };
}

export function moveQueuedResearch(state: TechState, fromIndex: number, toIndex: number): TechState {
  if (!canMoveQueuedResearch(state, fromIndex, toIndex)) return state;
  return {
    ...state,
    researchQueue: moveQueuedId(state.researchQueue, fromIndex, toIndex),
  };
}

export function removeQueuedResearch(state: TechState, index: number): TechState {
  if (index < 0 || index >= state.researchQueue.length) return state;
  const reduced = removeQueuedId(state.researchQueue, index);
  return {
    ...state,
    researchQueue: sanitizeResearchQueue(state.completed, state.currentResearch, reduced),
  };
}

export function activateNextQueuedResearch(state: TechState): TechState {
  if (state.currentResearch) return state;
  const normalized = sanitizeResearchQueue(state.completed, null, state.researchQueue);

  const [currentResearch, ...researchQueue] = normalized;
  if (!currentResearch) {
    return state.researchQueue.length === 0
      ? state
      : { ...state, researchQueue: [] };
  }
  return {
    ...startResearch(state, currentResearch),
    researchQueue,
  };
}
