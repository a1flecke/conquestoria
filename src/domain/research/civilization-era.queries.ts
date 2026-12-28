import type { GameState } from '@/core/types';
import {
  type CivilizationEra, civilizationEraFromNumber, getCivilizationLiveness, requireMajorCiv, type WorldAge, worldAgeFromNumber,
} from '@/domain/civs';
import { oncePerSize } from '@/kernel/memoize';
import { getEraAdvancementFraction } from './era-pacing.queries';
import type { Tech } from './tech.types';
import { TECH_TREE } from './tech-definitions.catalog';

export function getEraAdvancementTechs(era: number): Tech[] {
  return TECH_TREE.filter(tech => tech.era === era && tech.countsForEraAdvancement !== false);
}

/** What an era check reads of the tree, worked out once: the era of a civ is asked many times a round (#2303). */
const getEraIndex = oncePerSize(() => TECH_TREE.length, () => {
  const eras = [...new Set(TECH_TREE.map(tech => tech.era))];
  return {
    maxEra: Math.max(1, ...eras),
    advancementIds: new Map(eras.map(era => [era, getEraAdvancementTechs(era).map(tech => tech.id)])),
  };
});

function reachesEra(completed: ReadonlySet<string>, era: number): boolean {
  const advancementIds = getEraIndex().advancementIds.get(era) ?? [];
  if (advancementIds.length === 0) return false;
  let count = 0;
  for (const id of advancementIds) if (completed.has(id)) count += 1;
  return count >= Math.ceil(advancementIds.length * getEraAdvancementFraction(era));
}

export function hasReachedEraThreshold(completedTechIds: readonly string[], era: number): boolean {
  return reachesEra(new Set(completedTechIds), era);
}

export function resolveCivilizationEra(completedTechIds: readonly string[]): CivilizationEra {
  const { maxEra } = getEraIndex();
  const completed = new Set(completedTechIds);
  let era = 1;

  for (let candidate = 2; candidate <= maxEra; candidate++) {
    if (!reachesEra(completed, candidate)) break;
    era = candidate;
  }

  return civilizationEraFromNumber(era);
}

export function resolveWorldAge(state: Pick<GameState, 'civilizations' | 'cities' | 'units'>): WorldAge {
  const active = Object.keys(state.civilizations)
    .filter(civId => getCivilizationLiveness(state, civId).living)
    .map(civId => requireMajorCiv(state.civilizations, civId, 'resolveWorldAge'));
  if (active.length === 0) return worldAgeFromNumber(1);
  const required = Math.floor(active.length / 2) + 1;
  const eras = active.map(civ => resolveCivilizationEra(civ.techState.completed));
  return worldAgeFromNumber(Math.max(1, ...eras.filter(candidate => eras.filter(era => era >= candidate).length >= required)));
}
