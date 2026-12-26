import { assignCityFocus, normalizeWorkedTilesForCity } from '@/systems/city-work-system';

type GameState = Parameters<typeof assignCityFocus>[0];
type City = GameState['cities'][string];

export interface DisplayedCityWorkView {
  state: GameState;
  city: City;
}

/** What the city's worked land would be under its current focus; a preview the panel draws, never published. */
export function getDisplayedCityWorkView(state: GameState, city: City): DisplayedCityWorkView {
  const result = city.focus === 'custom'
    ? normalizeWorkedTilesForCity(state, city.id)
    : assignCityFocus(state, city.id, city.focus);
  return {
    state: result.state,
    city: result.state.cities[city.id] ?? city,
  };
}
