import { requireIndex } from '@/kernel/record-entry';
import { estimateTurnsToComplete } from '@/domain/production';
import { getEffectiveTechCost, type Tech, TECH_TREE, type TechState, type TechTrack } from '@/domain/research';

export type TechNodeState = 'completed' | 'current' | 'queued' | 'available' | 'next-layer' | 'locked';
export type TechEdgeState = 'satisfied' | 'planned' | 'open' | 'blocked';
export type TechTreeZoom = 'focus' | 'known' | 'all';

export interface TechProgressionNode {
  tech: Tech;
  state: TechNodeState;
  track: TechTrack;
  era: number;
  visibleByDefault: boolean;
  prerequisiteIds: string[];
  satisfiedPrerequisiteIds: string[];
  missingPrerequisiteIds: string[];
  turnsToResearch: number | null;
  revealed: boolean;
  visibleInFocus: boolean;
  visibleInKnown: boolean;
}

export interface TechProgressionEdge {
  fromId: string;
  toId: string;
  state: TechEdgeState;
  visibleByDefault: boolean;
}

export interface TechProgressionView {
  tracks: TechTrack[];
  nodes: TechProgressionNode[];
  nodesById: Map<string, TechProgressionNode>;
  edges: TechProgressionEdge[];
  defaultVisibleIds: Set<string>;
  visibleIds: Set<string>;
  knownVisibleIds: Set<string>;
  queueableIds: Set<string>;
  focusTechId: string | null;
  zoom: TechTreeZoom;
  selectedTechId: string | null;
  selectedPathIds: Set<string>;
  nextStepId: string | null;
}

export interface ResearchQueueTiming {
  startTurns: number;
  finishTurns: number;
}

export function getDerivedTechTracks(techs: Tech[] = TECH_TREE): TechTrack[] {
  const tracks: TechTrack[] = [];
  for (const tech of techs) {
    if (!tracks.includes(tech.track)) {
      tracks.push(tech.track);
    }
  }
  return tracks;
}

function buildPlannedCompletionSet(state: TechState): Set<string> {
  return new Set([
    ...state.completed,
    ...(state.currentResearch ? [state.currentResearch] : []),
    ...state.researchQueue,
  ]);
}

function hasAllPrerequisites(tech: Tech, ids: Set<string>): boolean {
  return tech.prerequisites.every(prereq => ids.has(prereq));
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

function getLastCompletedTechId(state: TechState): string | null {
  return state.completed.length > 0 ? requireIndex(state.completed, state.completed.length - 1) : null;
}

function collectPrerequisitePath(techId: string, path: Set<string>, techsById: ReadonlyMap<string, Tech>): void {
  const tech = techsById.get(techId);
  if (!tech || path.has(tech.id)) return;

  for (const prereq of tech.prerequisites) {
    collectPrerequisitePath(prereq, path, techsById);
  }
  path.add(tech.id);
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

export function buildTechProgressionView(
  state: TechState,
  options: { sciencePerTurn?: number; zoom?: TechTreeZoom; initialFocusTechId?: string; selectedTechId?: string | null; techs?: readonly Tech[] } = {},
): TechProgressionView {
  const techs = options.techs ?? TECH_TREE;
  // #1604: one index per view build. The era scan below used to run `techs.find` once per completed
  // technology, so a late-era civ paid (completed x catalogue) on every render and every selection change.
  // A caller-supplied `techs` subset is honoured, and first-match wins exactly as `find` did.
  const techsById = new Map<string, Tech>();
  for (const tech of techs) if (!techsById.has(tech.id)) techsById.set(tech.id, tech);
  const completed = new Set(state.completed);
  const planned = buildPlannedCompletionSet(state);
  const queueableIds = getQueueableResearchIds(state, [...techs]);
  const zoom = options.zoom ?? 'focus';
  const focusTechId = options.initialFocusTechId
    ?? state.currentResearch
    ?? state.researchQueue[0]
    ?? getLastCompletedTechId(state);
  const nodes: TechProgressionNode[] = [];
  const nodesById = new Map<string, TechProgressionNode>();
  const defaultVisibleIds = new Set<string>();
  const knownVisibleIds = new Set<string>();
  const visibleIds = new Set<string>();
  const sciencePerTurn = Math.max(1, options.sciencePerTurn ?? 1);
  const queueTiming = simulateResearchQueueTiming(state, sciencePerTurn, techs);
  const completedOrPlannedOrAvailable = new Set([
    ...planned,
    ...queueableIds,
  ]);
  const focusTech = focusTechId ? techsById.get(focusTechId) : undefined;
  const selectedTechId = options.selectedTechId ?? focusTechId;
  const selectedPathIds = new Set<string>();
  if (selectedTechId) {
    collectPrerequisitePath(selectedTechId, selectedPathIds, techsById);
  }

  const currentPlayerEra = Math.max(
    1,
    ...state.completed.map(id => techsById.get(id)?.era ?? 1),
    state.currentResearch ? (techsById.get(state.currentResearch)?.era ?? 1) : 1,
  );

  for (const tech of techs) {
    const satisfiedPrerequisiteIds = tech.prerequisites.filter(prereq => planned.has(prereq));
    const missingPrerequisiteIds = tech.prerequisites.filter(prereq => !planned.has(prereq));
    const everyPrereqPlanned = missingPrerequisiteIds.length === 0;
    const isAvailable = !completed.has(tech.id)
      && state.currentResearch !== tech.id
      && !state.researchQueue.includes(tech.id)
      && tech.prerequisites.every(prereq => completed.has(prereq));
    const isNextLayer = !isAvailable
      && !completed.has(tech.id)
      && state.currentResearch !== tech.id
      && !state.researchQueue.includes(tech.id)
      && everyPrereqPlanned;

    const nodeState: TechNodeState = completed.has(tech.id)
      ? 'completed'
      : state.currentResearch === tech.id
        ? 'current'
        : state.researchQueue.includes(tech.id)
          ? 'queued'
          : isAvailable
            ? 'available'
            : isNextLayer
              ? 'next-layer'
              : 'locked';

    const revealed = nodeState !== 'locked'
      || tech.prerequisites.every(prereq => completedOrPlannedOrAvailable.has(prereq));
    const isFocusTech = focusTechId === tech.id;
    const isFocusParent = Boolean(focusTech?.prerequisites.includes(tech.id));
    const isFocusChild = tech.prerequisites.includes(focusTechId ?? '') && revealed;
    const isFocusNeighbor = isFocusTech || isFocusChild || isFocusParent;
    const visibleInKnown = revealed;
    const visibleInFocus = (
      nodeState !== 'locked'
      || isFocusNeighbor
      || (revealed && tech.era <= currentPlayerEra + 1)
    );
    const visibleByDefault = visibleInFocus;
    const queuedIndex = state.researchQueue.indexOf(tech.id);
    const effectiveCost = getEffectiveTechCost(tech, state.completed);
    const turnsToResearch = queueTiming.get(tech.id)?.finishTurns
      ?? (queuedIndex >= 0 || queueableIds.has(tech.id)
        ? estimateTurnsToComplete({ cost: effectiveCost, outputPerTurn: sciencePerTurn })
        : null);

    if (visibleByDefault) defaultVisibleIds.add(tech.id);
    if (visibleInKnown) knownVisibleIds.add(tech.id);
    if (zoom === 'all' || (zoom === 'known' && visibleInKnown) || (zoom === 'focus' && visibleInFocus)) {
      visibleIds.add(tech.id);
    }

    const node: TechProgressionNode = {
      tech,
      state: nodeState,
      track: tech.track,
      era: tech.era,
      visibleByDefault,
      prerequisiteIds: tech.prerequisites,
      satisfiedPrerequisiteIds,
      missingPrerequisiteIds,
      turnsToResearch,
      revealed,
      visibleInFocus,
      visibleInKnown,
    };

    nodes.push(node);
    nodesById.set(tech.id, node);
  }

  const edges: TechProgressionEdge[] = [];
  for (const tech of techs) {
    for (const prereq of tech.prerequisites) {
      const prereqNode = nodesById.get(prereq);
      const targetNode = nodesById.get(tech.id);
      if (!prereqNode || !targetNode) continue;

      const stateForEdge: TechEdgeState = completed.has(prereq)
        ? 'satisfied'
        : planned.has(prereq)
          ? 'planned'
          : queueableIds.has(prereq)
            ? 'open'
            : 'blocked';

      edges.push({
        fromId: prereq,
        toId: tech.id,
        state: stateForEdge,
        visibleByDefault: prereqNode.visibleByDefault && targetNode.visibleByDefault,
      });
    }
  }

  return {
    tracks: getDerivedTechTracks([...techs]),
    nodes,
    nodesById,
    edges,
    defaultVisibleIds,
    visibleIds,
    knownVisibleIds,
    queueableIds,
    focusTechId,
    zoom,
    selectedTechId,
    selectedPathIds,
    nextStepId: [...selectedPathIds].find(techId =>
      !completed.has(techId)
      && state.currentResearch !== techId
      && !state.researchQueue.includes(techId)
      && queueableIds.has(techId)) ?? null,
  };
}
