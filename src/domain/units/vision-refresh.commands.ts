import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import { getOwnedUnits, withMajorCiv } from '@/domain/civs';
import {
  applyReconReveals,
  getCivCityVisionBonus,
  refreshLastSeenPresentationsForCiv,
  updateVisibility,
} from '@/domain/visibility';
import { createUnitVisionBonus } from './unit-vision.queries';

/** Recomputes what `civId` sees now from its units and cities, and remembers it. */
export function updateAndRefreshVisibility(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ?.visibility) return state;
  const units = getOwnedUnits(state, civId);
  const cityPositions = civ.cities
    .map(id => state.cities[id]?.position)
    .filter((p): p is HexCoord => p !== undefined);
  const update = updateVisibility(
    civ.visibility,
    units,
    state.map,
    cityPositions,
    createUnitVisionBonus(state, civId),
    getCivCityVisionBonus(state, civId),
  );
  let next: GameState = withMajorCiv(state, civId, current => ({ ...current, visibility: update.visibility }));
  next = refreshLastSeenPresentationsForCiv(next, civId, update);
  next = applyReconReveals(next, civId);
  return next;
}
