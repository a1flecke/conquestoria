import { requireIndex } from '@/systems/record-entry';
import type { City, CityMaturity } from '@/core/types';
import { getTechById } from './tech-system';

export interface CityMaturityDefinition {
  id: CityMaturity;
  era: number;
  populationRequired: number;
  maturityTechsRequired: number;
  requiresQualifyingTechAtEra: boolean;
}

export const CITY_MATURITY_DEFINITIONS: CityMaturityDefinition[] = [
  { id: 'outpost', era: 1, populationRequired: 1, maturityTechsRequired: 0, requiresQualifyingTechAtEra: false },
  { id: 'village', era: 2, populationRequired: 3, maturityTechsRequired: 1, requiresQualifyingTechAtEra: true },
  { id: 'town', era: 3, populationRequired: 5, maturityTechsRequired: 2, requiresQualifyingTechAtEra: true },
  { id: 'city', era: 4, populationRequired: 8, maturityTechsRequired: 3, requiresQualifyingTechAtEra: true },
  { id: 'metropolis', era: 5, populationRequired: 12, maturityTechsRequired: 4, requiresQualifyingTechAtEra: true },
];

export const INITIAL_CITY_MATURITY: CityMaturity = 'outpost';
export const INITIAL_CITY_FOCUS = 'balanced' as const;

export const INITIAL_CITY_MATURITY_TECH_IDS = new Set([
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

export function getCityMaturityDefinition(id: CityMaturity): CityMaturityDefinition {
  return CITY_MATURITY_DEFINITIONS.find(def => def.id === id) ?? requireIndex(CITY_MATURITY_DEFINITIONS, 0);
}

export function resolveCityMaturity(population: number, completedTechs: readonly string[]): CityMaturity {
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

export interface CityMaturityApplicationResult {
  city: City;
  previous: CityMaturity;
  current: CityMaturity;
  changed: boolean;
}

export function applyCityMaturity(city: City, completedTechs: readonly string[]): CityMaturityApplicationResult {
  const current = resolveCityMaturity(city.population, completedTechs);
  const previous = city.maturity ?? INITIAL_CITY_MATURITY;
  return {
    city: { ...city, maturity: current },
    previous,
    current,
    changed: previous !== current,
  };
}
