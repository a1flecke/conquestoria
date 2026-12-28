import type { GameState, HexCoord, Unit } from '@/core/types';
import { getOwnedUnits, withMajorCiv } from '@/domain/civs';
import { getNetworkUnitVisionBonus } from '@/domain/networks';
import { applyReconReveals, getCivCityVisionBonus, updateVisibility } from './fog-of-war';
import { refreshLastSeenPresentationsForCiv } from './last-seen-presentation';
import { getActiveNationalProjectsForCiv } from './national-project-system';
import { getVisionBonus } from './unit-modifier-system';

/**
 * The extra sight `civId`'s techs, national projects and network give each of its units. Every `updateVisibility` call
 * for a civ in play passes this: a call that leaves a source out fogs what that source had revealed.
 */
export function createUnitVisionBonus(state: GameState, civId: string): (unit: Unit) => number {
  const completedTechs = state.civilizations[civId]?.techState.completed ?? [];
  const activeNationalProjects = getActiveNationalProjectsForCiv(state, civId);
  return unit => getVisionBonus(unit.type, completedTechs, activeNationalProjects)
    + getNetworkUnitVisionBonus(state, unit.id);
}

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
