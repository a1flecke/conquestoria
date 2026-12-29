import type { GameState, TradeRoute } from '@/core/types';
import { mapDistance } from '@/kernel/hex-utils';

/** Any owned tile counts, unlike `isCityCoastal` in `@/domain/cities`, which reads only the centre and its neighbours. */
function cityOwnsSeaTile(state: GameState, cityId: string): boolean {
  return state.cities[cityId]?.ownedTiles.some(coord => {
    const tile = state.map.tiles[`${coord.q},${coord.r}`];
    return tile?.terrain === 'coast' || tile?.terrain === 'ocean';
  }) ?? false;
}

export function hasCityRequirement(state: GameState, cityId: string, requirement: 'river' | 'coastal' | 'any'): boolean {
  const city = state.cities[cityId];
  if (!city) {
    return false;
  }

  if (requirement === 'river') {
    return city.ownedTiles.some(coord => state.map.tiles[`${coord.q},${coord.r}`]?.hasRiver);
  }
  if (requirement === 'coastal') {
    return cityOwnsSeaTile(state, cityId);
  }
  return true;
}

function getRouteDistance(state: GameState, route: TradeRoute): number {
  const fromCity = state.cities[route.fromCityId];
  const toCity = state.cities[route.toCityId];
  if (!fromCity || !toCity) {
    return 0;
  }

  return mapDistance(state.map, fromCity.position, toCity.position);
}

export function routeMatchesLegendaryWonderRequirement(
  state: GameState,
  route: TradeRoute,
  requirement: 'any' | 'coastal' | 'overseas' | 'long-range' = 'any',
  minimumRouteDistance = 0,
): boolean {
  if (requirement === 'any') {
    return true;
  }

  const fromCoastal = cityOwnsSeaTile(state, route.fromCityId);
  const toCoastal = cityOwnsSeaTile(state, route.toCityId);
  const coastalRoute = fromCoastal || toCoastal;

  if (requirement === 'coastal') {
    return coastalRoute;
  }

  if (requirement === 'overseas') {
    return coastalRoute && Boolean(route.foreignCivId);
  }

  return coastalRoute && getRouteDistance(state, route) >= minimumRouteDistance;
}
