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

/** What an era check reads of the tree, worked out once: the era of a civ is asked many times a round (#2303). */
let eraIndex: { size: number; maxEra: number; advancementIds: ReadonlyMap<number, readonly string[]> } | null = null;

function getEraIndex() {
  if (eraIndex?.size !== TECH_TREE.length) {
    const eras = [...new Set(TECH_TREE.map(tech => tech.era))];
    eraIndex = {
      size: TECH_TREE.length,
      maxEra: Math.max(1, ...eras),
      advancementIds: new Map(eras.map(era => [era, getEraAdvancementTechs(era).map(tech => tech.id)])),
    };
  }
  return eraIndex;
}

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
    .map(civId => requireIndex(state.civilizations, civId));
  if (active.length === 0) return worldAgeFromNumber(1);
  const required = Math.floor(active.length / 2) + 1;
  const eras = active.map(civ => resolveCivilizationEra(civ.techState?.completed ?? []));
  return worldAgeFromNumber(Math.max(1, ...eras.filter(candidate => eras.filter(era => era >= candidate).length >= required)));
}
