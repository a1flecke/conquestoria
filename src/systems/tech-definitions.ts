import { requireIndex } from '@/systems/record-entry';
import type { GameState, Tech } from '@/core/types';
import { getCivilizationLiveness } from './civilization-liveness';
import { civilizationEraFromNumber, worldAgeFromNumber } from './era-types';
import type { CivilizationEra, WorldAge } from './era-types';
import { TECH_TREE_ERAS_1_4 } from './tech-definitions-eras1-4';
import { TECH_TREE_ERAS_5_7 } from './tech-definitions-eras5-7';
import { TECH_TREE_ERAS_8 } from './tech-definitions-eras8';
import { TECH_TREE_ERAS_9 } from './tech-definitions-eras9';
import { TECH_TREE_ERAS_10 } from './tech-definitions-eras10';
import { TECH_TREE_ERAS_11 } from './tech-definitions-eras11';
import { TECH_TREE_ERAS_12 } from './tech-definitions-eras12';
import { TECH_TREE_ERAS_13 } from './tech-definitions-eras13';
import { getEraAdvancementFraction as getProfileEraAdvancementFraction, requireEraPacingProfile } from './era-pacing-profiles';

export { TECH_TREE_ERAS_1_4 } from './tech-definitions-eras1-4';
export { TECH_TREE_ERAS_5_7 } from './tech-definitions-eras5-7';
export { TECH_TREE_ERAS_8 } from './tech-definitions-eras8';
export { TECH_TREE_ERAS_9 } from './tech-definitions-eras9';
export { TECH_TREE_ERAS_10 } from './tech-definitions-eras10';
export { TECH_TREE_ERAS_11 } from './tech-definitions-eras11';
export { TECH_TREE_ERAS_12 } from './tech-definitions-eras12';
export { TECH_TREE_ERAS_13 } from './tech-definitions-eras13';

export const TECH_TREE: Tech[] = [
  ...TECH_TREE_ERAS_1_4,
  ...TECH_TREE_ERAS_5_7,
  ...TECH_TREE_ERAS_8,
  ...TECH_TREE_ERAS_9,
  ...TECH_TREE_ERAS_10,
  ...TECH_TREE_ERAS_11,
  ...TECH_TREE_ERAS_12,
  ...TECH_TREE_ERAS_13,
];

for (const tech of TECH_TREE) requireEraPacingProfile(tech.era);

export function getEraAdvancementTechs(era: number): Tech[] {
  return TECH_TREE.filter(tech => tech.era === era && tech.countsForEraAdvancement !== false);
}

export function getEraAdvancementFraction(era: number): number {
  return getProfileEraAdvancementFraction(era);
}

export function hasReachedEraThreshold(completedTechIds: readonly string[], era: number): boolean {
  const advancementTechs = getEraAdvancementTechs(era);
  if (advancementTechs.length === 0) return false;
  const completed = new Set(completedTechIds);
  const completedCount = advancementTechs.filter(tech => completed.has(tech.id)).length;
  return completedCount >= Math.ceil(advancementTechs.length * getEraAdvancementFraction(era));
}

export function resolveCivilizationEra(completedTechIds: readonly string[]): CivilizationEra {
  const maxEra = Math.max(1, ...TECH_TREE.map(tech => tech.era));
  let era = 1;

  for (let candidate = 2; candidate <= maxEra; candidate++) {
    if (!hasReachedEraThreshold(completedTechIds, candidate)) break;
    era = candidate;
  }

  return civilizationEraFromNumber(era);
}

export function resolveWorldAge(state: Pick<GameState, 'civilizations' | 'cities' | 'units'>): WorldAge {
  const active = Object.keys(state.civilizations)
    .filter(civId => getCivilizationLiveness(state, civId).living)
    .map(civId => requireIndex(state.civilizations, civId));
  if (active.length === 0) return worldAgeFromNumber(1);
  const required = Math.floor(active.length / 2) + 1;
  const eras = active.map(civ => resolveCivilizationEra(civ.techState?.completed ?? []));
  return worldAgeFromNumber(Math.max(1, ...eras.filter(candidate => eras.filter(era => era >= candidate).length >= required)));
}
