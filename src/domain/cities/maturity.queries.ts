import { getTechById } from '@/domain/research';
import type { CityMaturity } from './city.types';
import { CITY_MATURITY_DEFINITIONS } from './maturity.catalog';

const INITIAL_CITY_MATURITY_TECH_IDS = new Set([
  'early-empire',
  'state-workforce',
  'civil-service',
  'foundations',
  'masonry',
  'aqueducts',
  'arches',
  'city-planning',
  'granary-design',
  'crop-rotation',
  'fertilization',
  'sanitation',
  'medicine',
  'surgery',
  'engineering',
  'currency',
  'global-logistics',
  'mass-media',
]);

export function isCityMaturityTech(techId: string): boolean {
  // #1604: this ran inside a loop over a civ's completed technologies (up to 400), so `TECH_TREE.find` made it
  // (completed x catalogue) on every maturity resolution. `getTechById` is the Map-backed accessor.
  const tech = getTechById(techId);
  return Boolean(tech?.countsForCityMaturity || INITIAL_CITY_MATURITY_TECH_IDS.has(techId));
}

export function countCityMaturityTechs(completedTechs: readonly string[]): number {
  return completedTechs.filter(isCityMaturityTech).length;
}

function hasMaturityTechAtEra(completedTechs: readonly string[], era: number): boolean {
  return completedTechs.some(techId => {
    const tech = getTechById(techId);
    return tech?.era === era && isCityMaturityTech(techId);
  });
}

export function resolveCityMaturity(population: number, completedTechs: readonly string[]): CityMaturity {
  if (!Number.isFinite(population)) return 'outpost';
  const qualifyingCount = countCityMaturityTechs(completedTechs);
  let result: CityMaturity = 'outpost';
  for (const definition of CITY_MATURITY_DEFINITIONS) {
    const hasPopulation = population >= definition.populationRequired;
    const hasTechCount = qualifyingCount >= definition.maturityTechsRequired;
    const hasEraTech = !definition.requiresQualifyingTechAtEra || hasMaturityTechAtEra(completedTechs, definition.era);
    if (hasPopulation && hasTechCount && hasEraTech) {
      result = definition.id;
    }
  }
  return result;
}
