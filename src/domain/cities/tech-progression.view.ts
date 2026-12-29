import { estimateTurnsToComplete } from '@/domain/production';
import { getEffectiveTechCost, type Tech, TECH_TREE, type TechState, type TechTrack } from '@/domain/research';
import { requireIndex } from '@/kernel/record-entry';
import {
  buildPlannedCompletionSet,
  getQueueableResearchIds,
  simulateResearchQueueTiming,
} from './research-queue.queries';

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

export function getDerivedTechTracks(techs: Tech[] = TECH_TREE): TechTrack[] {
  const tracks: TechTrack[] = [];
  for (const tech of techs) {
    if (!tracks.includes(tech.track)) {
      tracks.push(tech.track);
    }
  }
  return tracks;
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
