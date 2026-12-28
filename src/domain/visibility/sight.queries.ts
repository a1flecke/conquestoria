import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import { resolveCivDefinition } from '@/domain/civs';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { canonicalVisibilityCoord } from './visibility-map.queries';

/**
 * The civilization bonus to a city's own sight (#1692 A6): England "Rule Britannia" and the custom Naval Supremacy
 * trait see farther from coastal cities. Returns undefined for every other civilization, so callers pay nothing.
 * Every `updateVisibility` caller that passes city positions passes this too.
 */
export function getCivCityVisionBonus(
  state: GameState,
  civId: string,
): ((cityPosition: HexCoord) => number) | undefined {
  const bonus = resolveCivDefinition(state, state.civilizations[civId]?.civType ?? '')?.bonusEffect;
  if (bonus?.type !== 'naval_bonus' || bonus.visionBonus <= 0) return undefined;
  const map = state.map;
  return (cityPosition) => {
    const center = canonicalVisibilityCoord(cityPosition, map);
    const neighbors = mapNeighbors(map, center);
    const coastal = neighbors.some(coord => {
      const terrain = map.tiles[hexKey(coord)]?.terrain;
      return terrain === 'ocean' || terrain === 'coast';
    });
    return coastal ? bonus.visionBonus : 0;
  };
}

export function getTerrainVisionBonus(terrain: string): number {
  if (terrain === 'hills') return 1;
  if (terrain === 'jungle') return -1;
  return 0;
}
