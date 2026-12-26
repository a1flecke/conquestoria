import type { Draft } from '@/kernel/immutability';
import type { Tech, TechState } from '@/core/types';
import { TECH_TREE } from './tech-definitions';
import { oncePerSize } from '@/kernel/memoize';

export { TECH_TREE };

export function createTechState(): Draft<TechState> {
  return {
    completed: [],
    currentResearch: null,
    researchQueue: [],
    researchProgress: 0,
    trackPriorities: {
      military: 'medium', economy: 'medium', science: 'medium',
      civics: 'medium', exploration: 'medium',
      agriculture: 'medium', medicine: 'medium', philosophy: 'medium',
      arts: 'medium', maritime: 'medium', metallurgy: 'medium',
      construction: 'medium', communication: 'medium', espionage: 'medium',
      spirituality: 'medium',
    },
  };
}

export function getAvailableTechs(state: TechState): Tech[] {
  return TECH_TREE.filter(tech => {
    if (state.completed.includes(tech.id)) return false;
    if (state.currentResearch === tech.id) return false;
    return tech.prerequisites.every(prereq => state.completed.includes(prereq));
  });
}

export function startResearch(state: TechState, techId: string): TechState {
  // Preserve banked overflow science when choosing a new tech after a completion
  // (when `currentResearch === null`); switching away from an active tech still resets progress.
  const carried = state.currentResearch === null && Number.isFinite(state.researchProgress)
    ? Math.max(0, state.researchProgress)
    : 0;
  return {
    ...state,
    currentResearch: techId,
    researchProgress: carried,
  };
}

export interface ResearchResult {
  state: TechState;
  completedTech: string | null;
  /**
   * Science left over after `completedTech` finished, moved into the queued
   * successor's `researchProgress` — or banked in `researchProgress` while
   * `currentResearch` is `null` so the next `startResearch` call receives it
   * (#1942). `0` when nothing completed or when the completion was exact. At
   * most one technology completes per call, so a successor can briefly hold
   * progress at or above its own effective cost until the next `processResearch` call.
   */
  carriedProgress: number;
}

export function sanitizeResearchQueue(
  completed: readonly string[],
  currentResearch: string | null,
  queue: readonly string[],
): string[] {
  const satisfied = new Set<string>(completed);
  if (currentResearch) satisfied.add(currentResearch);
  const seen = new Set<string>();
  const valid: string[] = [];

  for (const techId of queue) {
    if (satisfied.has(techId) || seen.has(techId)) continue;
    const tech = getTechById(techId);
    if (!tech || !tech.prerequisites.every(prereq => satisfied.has(prereq))) continue;
    valid.push(tech.id);
    seen.add(tech.id);
    satisfied.add(tech.id);
  }

  return valid;
}

export function processResearch(state: TechState, sciencePoints: number): ResearchResult {
  if (!state.currentResearch) {
    return { state, completedTech: null, carriedProgress: 0 };
  }

  const tech = TECH_TREE.find(t => t.id === state.currentResearch);
  if (!tech) {
    return { state, completedTech: null, carriedProgress: 0 };
  }

  const safeProgress = Number.isFinite(state.researchProgress) ? Math.max(0, state.researchProgress) : 0;
  const safeScience = Number.isFinite(sciencePoints) ? Math.max(0, sciencePoints) : 0;
  const newProgress = safeProgress + safeScience;
  const effectiveCost = getEffectiveTechCost(tech, state.completed);

  if (newProgress >= effectiveCost) {
    const nextCompleted = [...state.completed, tech.id];
    const [nextQueuedResearch, ...remainingQueue] = sanitizeResearchQueue(nextCompleted, null, state.researchQueue);
    const overflow = newProgress - effectiveCost;
    const carriedProgress = overflow;
    return {
      state: {
        ...state,
        completed: nextCompleted,
        currentResearch: nextQueuedResearch ?? null,
        researchQueue: remainingQueue,
        researchProgress: carriedProgress,
      },
      completedTech: tech.id,
      carriedProgress,
    };
  }

  return {
    state: {
      ...state,
      researchProgress: newProgress,
    },
    completedTech: null,
    carriedProgress: 0,
  };
}

/**
 * Babylon "Cradle of Knowledge" (#1692 A3): completes one technology outright. The choice is deterministic and
 * modest: the cheapest technology whose prerequisites are met and that is not the one being researched (ties by
 * id), so current research and its progress are never disturbed. Returns the unchanged state when nothing is
 * available.
 */
export function grantFreeTech(state: TechState): { state: TechState; grantedTech: string | null } {
  const candidate = getAvailableTechs(state)
    .slice()
    .sort((a, b) => getEffectiveTechCost(a, state.completed) - getEffectiveTechCost(b, state.completed) || a.id.localeCompare(b.id))[0];
  if (!candidate) return { state, grantedTech: null };
  return {
    state: {
      ...state,
      completed: [...state.completed, candidate.id],
      researchQueue: state.researchQueue.filter(id => id !== candidate.id),
    },
    grantedTech: candidate.id,
  };
}

export function isTechCompleted(state: TechState, techId: string): boolean {
  return state.completed.includes(techId);
}

/**
 * Apply a bonus science amount to the tech state, handling completion if the
 * progress meets or exceeds the tech cost. Use this instead of directly
 * mutating `researchProgress` to avoid the "100% but not completed" display bug.
 *
 * With no active research the bonus is discarded, exactly as `processResearch`
 * and #1413's overflow rule treat science with no destination: banking it into
 * `researchProgress` would only park the reward in a field no system can ever
 * spend (`startResearch` wipes it when a project begins). Callers that want a
 * fallback for an idle civ decide it themselves — the established convention is
 * gold (village rewards, natural-wonder discoveries) or no credit (trade
 * deliveries, city-state ally bonuses).
 */
export function applyResearchBonus(state: TechState, scienceBonus: number): ResearchResult {
  if (!state.currentResearch) {
    return {
      state,
      completedTech: null,
      carriedProgress: 0,
    };
  }
  return processResearch(state, scienceBonus);
}

// A Map, not `TECH_TREE.find`: callers look techs up inside loops over a civ's completed techs (a research-count quest step, the
// city panel's wonder presentation), which made one call (completed x catalogue) comparisons. The tree is static; the length
// check rebuilds the index if a caller ever extends the array in place.
const techsById = oncePerSize(() => TECH_TREE.length, () => {
  const index = new Map<string, Tech>();
  // First match wins, exactly as `find` did if an id were ever duplicated.
  for (const tech of TECH_TREE) if (!index.has(tech.id)) index.set(tech.id, tech);
  return index;
});

export function getTechById(id: string): Tech | undefined {
  return techsById().get(id);
}

/**
 * The single source of truth for a tech's research cost. Cloud Computing discounts
 * unresearched science-track techs by 15% — every reader of `tech.cost` for research-progress
 * purposes MUST go through this function instead (turn-manager, tech-progression, tech-panel,
 * pacing ETA estimates) so the discount is never silently bypassed.
 */
export function getEffectiveTechCost(tech: Tech, completedTechs: readonly string[]): number {
  if (tech.track === 'science' && completedTechs.includes('cloud-computing')) {
    return Math.ceil(tech.cost * 0.85);
  }
  return tech.cost;
}
