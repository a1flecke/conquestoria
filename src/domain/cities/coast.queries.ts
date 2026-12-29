import type { GameState } from '@/core/types';
import type { GameMap } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapNeighbors, wrapHexCoord } from '@/kernel/hex-utils';
import type { City } from './city.types';

export function isPositionCoastal(position: HexCoord, map: GameMap): boolean {
  const canonical = map.wrapsHorizontally ? wrapHexCoord(position, map.width) : position;
  const coordsToCheck = [canonical, ...mapNeighbors(map, canonical)];
  return coordsToCheck.some(coord => {
    const t = map.tiles[hexKey(coord)];
    return t?.terrain === 'ocean' || t?.terrain === 'coast';
  });
}

export function isCityCoastal(city: City, map: GameMap): boolean {
  return isPositionCoastal(city.position, map);
}

/** #1107 — does this civilization currently own at least one genuinely coastal city? */
export function civHasCoastalCity(state: GameState, civId: string): boolean {
  const civ = state.civilizations[civId];
  if (!civ) return false;
  return civ.cities.some(cityId => {
    const city = state.cities[cityId];
    return city && city.owner === civId ? isCityCoastal(city, state.map) : false;
  });
}
