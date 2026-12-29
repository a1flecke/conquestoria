import { oncePerSize } from '@/kernel/memoize';
import type { Tech, TechState } from './tech.types';
import { TECH_TREE } from './tech-definitions.catalog';

export function getAvailableTechs(state: TechState): Tech[] {
  return TECH_TREE.filter(tech => {
    if (state.completed.includes(tech.id)) return false;
    if (state.currentResearch === tech.id) return false;
    return tech.prerequisites.every(prereq => state.completed.includes(prereq));
  });
}

export function isTechCompleted(state: TechState, techId: string): boolean {
  return state.completed.includes(techId);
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
 * purposes MUST go through this function instead (turn-manager, tech-progression.view, tech-panel,
 * pacing ETA estimates) so the discount is never silently bypassed.
 */
export function getEffectiveTechCost(tech: Tech, completedTechs: readonly string[]): number {
  if (tech.track === 'science' && completedTechs.includes('cloud-computing')) {
    return Math.ceil(tech.cost * 0.85);
  }
  return tech.cost;
}
