import type { GameState } from '@/core/types';
import type { LegendaryWonderProject } from './wonder.types';
import { getLegendaryWonderDefinition } from '@/domain/production';
import { requireIndex } from '@/kernel/record-entry';

export function getLegendaryWonderAvailabilityKey(civId: string, wonderId: string): string {
  return `${civId}:${wonderId}`;
}

export function buildLegendaryWonderProjectKey(civId: string, cityId: string, wonderId: string): string {
  return `${wonderId}:${civId}:${cityId}`;
}

export function isLegendaryWonderStillAvailable(state: GameState, wonderId: string): boolean {
  return !state.completedLegendaryWonders?.[wonderId];
}

function shouldKeepLegendaryWonderProject(state: GameState, project: LegendaryWonderProject): boolean {
  const completion = state.completedLegendaryWonders?.[project.wonderId];
  if (!completion) {
    return true;
  }

  return project.phase === 'completed'
    && completion.ownerId === project.ownerId
    && completion.cityId === project.cityId;
}

export function sanitizeLegendaryWonderProjects(state: GameState): Record<string, LegendaryWonderProject> {
  // #1934: a loop, not entries/filter/fromEntries: same keys in the same order (project keys are never integer-like),
  // without building two intermediate arrays of the whole table on every call.
  const projects = state.legendaryWonderProjects ?? {};
  const kept: Record<string, LegendaryWonderProject> = {};
  for (const key in projects) {
    const project = requireIndex(projects, key);
    if (shouldKeepLegendaryWonderProject(state, project)) kept[key] = project;
  }
  return kept;
}

export function findLegendaryWonderProjectEntry(
  state: GameState,
  civId: string,
  cityId: string,
  wonderId: string,
): [string, LegendaryWonderProject] | undefined {
  return Object.entries(state.legendaryWonderProjects ?? {}).find(([, project]) =>
    project.ownerId === civId
    && project.cityId === cityId
    && project.wonderId === wonderId,
  );
}

export function hasActiveLegendaryWonderBuildForCiv(
  state: GameState,
  civId: string,
  wonderId: string,
  excludeCityId?: string,
): boolean {
  return Object.values(state.legendaryWonderProjects ?? {}).some(project =>
    project.ownerId === civId
    && project.wonderId === wonderId
    && project.phase === 'building'
    && project.cityId !== excludeCityId,
  );
}

export function getEffectiveLegendaryWonderInvestment(
  state: GameState,
  project: LegendaryWonderProject,
): number {
  const city = state.cities[project.cityId];
  if (project.phase === 'building' && city?.productionQueue[0] === `legendary:${project.wonderId}`) {
    return city.productionProgress;
  }
  return project.investedProduction;
}

export type LegendaryWonderProjectTable = Record<string, LegendaryWonderProject>;

/** One key per (owner, city, wonder); `\u0000` cannot occur in an id, so two triples never share a key. */
export function projectTripleKey(ownerId: string, cityId: string, wonderId: string): string {
  return `${ownerId}\u0000${cityId}\u0000${wonderId}`;
}

/**
 * #1934: the table key of the FIRST project (in iteration order) for each (owner, city, wonder) triple: exactly what
 * `findLegendaryWonderProjectEntry`'s `find` returns, built in one pass instead of one scan per wonder per city.
 */
export function indexFirstProjectEntries(projects: LegendaryWonderProjectTable): Map<string, string> {
  const index = new Map<string, string>();
  for (const key in projects) {
    const project = requireIndex(projects, key);
    const triple = projectTripleKey(project.ownerId, project.cityId, project.wonderId);
    if (!index.has(triple)) index.set(triple, key);
  }
  return index;
}

export function getLegendaryWonderProjectDefinition(state: GameState, wonderId: string) {
  const project = Object.values(state.legendaryWonderProjects ?? {}).find(candidate => candidate.wonderId === wonderId);
  if (!project) {
    return undefined;
  }
  return getLegendaryWonderDefinition(project.wonderId);
}
