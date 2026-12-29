import type { GameState } from '@/core/types';

export function tickOccupiedCities(state: GameState): GameState {
  const cities = Object.fromEntries(
    Object.entries(state.cities).map(([cityId, city]) => {
      if (!city.occupation) {
        return [cityId, city];
      }

      const turnsRemaining = Number.isFinite(city.occupation.turnsRemaining)
        ? city.occupation.turnsRemaining - 1
        : 0;
      if (turnsRemaining <= 0) {
        return [cityId, { ...city, occupation: undefined }];
      }

      return [cityId, {
        ...city,
        occupation: {
          ...city.occupation,
          turnsRemaining,
        },
      }];
    }),
  );

  const changed = Object.entries(cities).some(([cityId, city]) => city !== state.cities[cityId]);
  return changed ? { ...state, cities } : state;
}
