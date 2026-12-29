import type { City, CityMaturity } from './city.types';
import { resolveCityMaturity } from './maturity.queries';

export interface CityMaturityApplicationResult {
  city: City;
  previous: CityMaturity;
  current: CityMaturity;
  changed: boolean;
}

export function applyCityMaturity(city: City, completedTechs: readonly string[]): CityMaturityApplicationResult {
  const current = resolveCityMaturity(city.population, completedTechs);
  const previous = city.maturity;
  return {
    city: { ...city, maturity: current },
    previous,
    current,
    changed: previous !== current,
  };
}
