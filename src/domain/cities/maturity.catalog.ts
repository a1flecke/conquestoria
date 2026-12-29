import type { CityMaturity } from './city.types';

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
