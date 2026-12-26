import type { City, GameState } from '@/core/types';

export function getOccupiedCityMood(city: City): 0 | 1 | 2 {
  const turnsRemaining = city.occupation?.turnsRemaining ?? 0;
  if (!Number.isFinite(turnsRemaining)) return 0;
  if (turnsRemaining >= 6) return 2;
  if (turnsRemaining >= 1) return 1;
  return 0;
}

export function getOccupiedCityYieldMultiplier(city: City): 0.5 | 0.75 | 1 {
  const mood = getOccupiedCityMood(city);
  if (mood === 2) return 0.5;
  if (mood === 1) return 0.75;
  return 1;
}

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
