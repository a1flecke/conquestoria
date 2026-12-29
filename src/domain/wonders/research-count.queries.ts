import type { Civilization } from '@/core/types';
import type { LegendaryWonderProject } from './wonder.types';
import { getLegendaryWonderDefinition } from '@/domain/production';
import { getTechById } from '@/domain/research';

export function getRawResearchCount(civ: Civilization, track?: string): number {
  if (track) {
    return civ.techState.completed.filter(techId => getTechById(techId)?.track === track).length;
  }
  return civ.techState.completed.length;
}

export type ResearchCountStep = NonNullable<ReturnType<typeof getLegendaryWonderDefinition>>['questSteps'][number];

// Single source of truth for research_count progress: baseline-adjusted count vs target.
// Used by both step evaluation (completion) and quest-step description text (display) so
// the two can never drift out of sync.
export function getResearchCountProgress(
  project: LegendaryWonderProject,
  step: ResearchCountStep,
  civ: Civilization,
): { current: number; target: number } {
  if (step.type !== 'research_count') {
    throw new Error('Research progress requires a research_count quest step');
  }
  const rawBaseline = project.questBaselines?.[step.id] ?? 0;
  const baseline = Number.isFinite(rawBaseline) ? Math.max(0, rawBaseline) : 0;
  const raw = getRawResearchCount(civ, step.track);
  return {
    current: Math.max(0, raw - baseline),
    target: step.targetCount ?? 1,
  };
}
