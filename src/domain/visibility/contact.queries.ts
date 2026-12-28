import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import { hasCurrentVisibleEvidence } from './viewer-intel.queries';
import { getVisibility } from './visibility-map.queries';

export function hasExploredCoord(state: GameState, viewerCivId: string, coord: HexCoord): boolean {
  const vis = state.civilizations[viewerCivId]?.visibility;
  if (!vis) return false;
  const visibility = getVisibility(vis, coord);
  return visibility === 'visible' || visibility === 'fog';
}

export function hasDiscoveredMinorCiv(state: GameState, viewerCivId: string, minorCivId: string): boolean {
  const mc = state.minorCivs[minorCivId];
  if (!mc || mc.isDestroyed) return false;
  const city = state.cities[mc.cityId];
  if (!city) return false;
  return hasExploredCoord(state, viewerCivId, city.position);
}

export function hasDiscoveredCity(state: GameState, viewerCivId: string, cityId: string): boolean {
  const city = state.cities[cityId];
  if (!city) return false;
  return hasExploredCoord(state, viewerCivId, city.position);
}

export function hasMetCivilization(state: GameState, viewerCivId: string, targetCivId: string): boolean {
  if (viewerCivId === targetCivId) return true;

  const viewer = state.civilizations[viewerCivId];
  const target = state.civilizations[targetCivId];
  if (!viewer || !target) return false;
  const viewerKnown = viewer.knownCivilizations ?? [];
  const targetKnown = target.knownCivilizations ?? [];
  if (viewerKnown.includes(targetCivId)) return true;
  if (targetKnown.includes(viewerCivId)) return true;
  return hasMetCivilizationByCurrentEvidence(state, viewerCivId, targetCivId);
}

export function hasMetCivilizationByCurrentEvidence(
  state: GameState,
  viewerCivId: string,
  targetCivId: string,
  visibleTerritoryOwners?: () => ReadonlySet<string>,
): boolean {
  const viewer = state.civilizations[viewerCivId];
  const target = state.civilizations[targetCivId];
  if (!viewer || !target) return false;
  if (target.breakaway?.originOwnerId === viewerCivId) return true;
  if (viewer.breakaway?.originOwnerId === targetCivId) return true;

  if (viewer.diplomacy.atWarWith.includes(targetCivId) || target.diplomacy.atWarWith.includes(viewerCivId)) return true;
  if (
    viewer.diplomacy.treaties.some(t => t.civA === targetCivId || t.civB === targetCivId)
    || target.diplomacy.treaties.some(t => t.civA === viewerCivId || t.civB === viewerCivId)
  ) return true;

  return hasCurrentVisibleEvidence(state, viewerCivId, targetCivId, visibleTerritoryOwners);
}
