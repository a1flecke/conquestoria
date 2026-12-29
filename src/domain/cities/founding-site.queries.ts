import type { GameState } from '@/core/types';
import { isCityCenterTerrain, MIN_CITY_CENTER_DISTANCE } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexKey } from '@/kernel/hex-utils';
import { canonicalizeCityCoord, cityDistance } from './city-coords.queries';

export interface CityFoundingBlocker {
  reason: 'too-close' | 'invalid-terrain';
  cityId?: string;
  cityName?: string;
  distance?: number;
}

function isValidCityCenterTerrain(state: GameState, position: HexCoord): boolean {
  const tile = state.map.tiles[hexKey(canonicalizeCityCoord(position, state.map))];
  return Boolean(tile && isCityCenterTerrain(tile.terrain));
}

export function getCityFoundingBlockers(
  state: GameState,
  position: HexCoord,
): CityFoundingBlocker[] {
  const canonical = canonicalizeCityCoord(position, state.map);
  const blockers: CityFoundingBlocker[] = [];

  if (!isValidCityCenterTerrain(state, canonical)) {
    blockers.push({ reason: 'invalid-terrain' });
  }

  for (const city of Object.values(state.cities)) {
    const distance = cityDistance(canonical, city.position, state.map);
    if (distance < MIN_CITY_CENTER_DISTANCE) {
      blockers.push({
        reason: 'too-close',
        cityId: city.id,
        cityName: city.name,
        distance,
      });
    }
  }

  return blockers;
}

export function canFoundCityAt(
  state: GameState,
  position: HexCoord,
): boolean {
  return getCityFoundingBlockers(state, position).length === 0;
}
