import type { GameState } from '@/core/types';
import { getAvailableTechs, getEffectiveTechCost, type Tech, TECH_TREE, type TechState } from '@/domain/research';
import { requireIndex } from '@/kernel/record-entry';

export function needsResearchChoice(state: GameState, civId: string): boolean {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) {
    return false;
  }
  if (civ.techState.currentResearch) {
    return false;
  }
  // Research only accrues from cities, so a civilization that has not founded one yet has nothing
  // to decide (#1692): asking on turn 1 put a full-screen prompt over the map with invented estimates.
  if (!civ.cities.some(cityId => state.cities[cityId]?.owner === civId)) {
    return false;
  }
  return getAvailableTechs(civ.techState).length > 0;
}

export interface ResearchQueueTiming {
  startTurns: number;
  finishTurns: number;
}

export function buildPlannedCompletionSet(state: TechState): Set<string> {
  return new Set([
    ...state.completed,
    ...(state.currentResearch ? [state.currentResearch] : []),
    ...state.researchQueue,
  ]);
}

function hasAllPrerequisites(tech: Tech, ids: Set<string>): boolean {
  return tech.prerequisites.every(prereq => ids.has(prereq));
}

function isQueueOrderValid(state: TechState, queue: string[]): boolean {
  const satisfied = new Set([
    ...state.completed,
    ...(state.currentResearch ? [state.currentResearch] : []),
  ]);

  for (const techId of queue) {
    const tech = TECH_TREE.find(candidate => candidate.id === techId);
    if (!tech || !hasAllPrerequisites(tech, satisfied)) {
      return false;
    }
    satisfied.add(tech.id);
  }

  return true;
}

/**
 * #1413: true when finishing the active technology this round leaves science over that nothing can absorb.
 * `processResearch` carries overflow only into a QUEUED next technology (`carriedProgress = nextQueued ? overflow : 0`),
 * so with an empty queue the surplus is discarded. Mirrors that rule; it grants and changes nothing.
 */
export function wouldDiscardResearchOverflow(state: TechState, sciencePerTurn: number): boolean {
  if (!state.currentResearch || state.researchQueue.length > 0) return false;
  if (!Number.isFinite(sciencePerTurn) || !Number.isFinite(state.researchProgress) || sciencePerTurn <= 0) return false;
  const tech = TECH_TREE.find(candidate => candidate.id === state.currentResearch);
  if (!tech) return false;
  return state.researchProgress + sciencePerTurn > getEffectiveTechCost(tech, state.completed);
}

export function getQueueableResearchIds(state: TechState, techs: Tech[] = TECH_TREE): Set<string> {
  const queueable = new Set<string>();
  const planned = buildPlannedCompletionSet(state);

  for (const tech of techs) {
    if (state.completed.includes(tech.id)) continue;
    if (state.currentResearch === tech.id) continue;
    if (state.researchQueue.includes(tech.id)) continue;
    if (hasAllPrerequisites(tech, planned)) {
      queueable.add(tech.id);
    }
  }

  return queueable;
}

export function hasReachedResearchFrontier(state: TechState, techs: readonly Tech[] = TECH_TREE): boolean {
  return state.currentResearch === null
    && state.researchQueue.length === 0
    && techs.every(tech => state.completed.includes(tech.id));
}

function moveQueuedId<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    !Number.isInteger(fromIndex)
    || !Number.isInteger(toIndex)
    || fromIndex < 0
    || toIndex < 0
    || fromIndex >= items.length
    || toIndex >= items.length
    || fromIndex === toIndex
  ) {
    return [...items];
  }

  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) {
    return [...items];
  }
  next.splice(toIndex, 0, moved);
  return next;
}

export function canMoveQueuedResearch(state: TechState, fromIndex: number, toIndex: number): boolean {
  if (
    !Number.isInteger(fromIndex)
    || !Number.isInteger(toIndex)
    || fromIndex < 0
    || toIndex < 0
    || fromIndex >= state.researchQueue.length
    || toIndex >= state.researchQueue.length
  ) {
    return false;
  }
  return isQueueOrderValid(state, moveQueuedId(state.researchQueue, fromIndex, toIndex));
}

/**
 * Simulates the research queue with the same overflow rules as live research
 * processing (MR4, #917): each simulated owner turn adds the full science rate,
 * completes at most one technology, and carries any leftover science into the
 * next queued technology — but never past the final queued item. Queued ETA
 * labels therefore match what the player actually sees turn by turn.
 */
export function simulateResearchQueueTiming(
  state: TechState,
  sciencePerTurn: number,
  techs: readonly Tech[] = TECH_TREE,
): Map<string, ResearchQueueTiming> {
  const timing = new Map<string, ResearchQueueTiming>();
  const completed = [...state.completed];
  const queuedIds = [
    ...(state.currentResearch ? [state.currentResearch] : []),
    ...state.researchQueue,
  ];
  const perTurnScience = Number.isFinite(sciencePerTurn) ? Math.max(1, sciencePerTurn) : 1;
  let elapsedTurns = 0;
  let progress = Number.isFinite(state.researchProgress) ? Math.max(0, state.researchProgress) : 0;

  for (let index = 0; index < queuedIds.length; index += 1) {
    const techId = requireIndex(queuedIds, index);
    const tech = techs.find(candidate => candidate.id === techId);
    if (!tech || completed.includes(techId)) {
      progress = 0;
      continue;
    }

    const startTurns = elapsedTurns;
    const effectiveCost = getEffectiveTechCost(tech, completed);
    const remainingScience = effectiveCost - progress;
    // One completion per turn: carried overflow that already meets the cost
    // still consumes the turn the technology completes on.
    const turnsToComplete = remainingScience > 0
      ? Math.ceil(remainingScience / perTurnScience)
      : 1;
    elapsedTurns += turnsToComplete;
    timing.set(techId, { startTurns, finishTurns: elapsedTurns });
    completed.push(techId);

    const hasSuccessor = index + 1 < queuedIds.length;
    progress = hasSuccessor
      ? progress + turnsToComplete * perTurnScience - effectiveCost
      : 0;
  }

  return timing;
}
