import type { GameState, HexCoord } from '@/core/types';
import { getVisibility } from './fog-of-war';
import { getOwnersWithVisibleTerritory, hasCurrentVisibleEvidence } from './viewer-intel';

export interface CivilizationContactTransition {
  civA: string;
  civB: string;
}

export function hasExploredCoord(state: GameState, viewerCivId: string, coord: HexCoord): boolean {
  const vis = state.civilizations[viewerCivId]?.visibility;
  if (!vis) return false;
  const visibility = getVisibility(vis, coord);
  return visibility === 'visible' || visibility === 'fog';
}

export function hasDiscoveredMinorCiv(state: GameState, viewerCivId: string, minorCivId: string): boolean {
  const mc = state.minorCivs?.[minorCivId];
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

export function recordCivilizationContact(
  state: GameState,
  civA: string,
  civB: string,
): CivilizationContactTransition | null {
  if (civA === civB) return null;
  const first = state.civilizations[civA];
  const second = state.civilizations[civB];
  if (!first || !second) return null;

  const firstKnown = first.knownCivilizations ?? [];
  const secondKnown = second.knownCivilizations ?? [];
  const wasKnown = firstKnown.includes(civB) || secondKnown.includes(civA);

  // Copy-on-write (#1996): only `state.civilizations` itself is replaced, never the civ records or
  // their lists, so a shallow copy of a published (frozen) state is safe to pass here.
  if (!firstKnown.includes(civB) || !secondKnown.includes(civA)) {
    state.civilizations = {
      ...state.civilizations,
      [civA]: firstKnown.includes(civB) ? first : { ...first, knownCivilizations: [...firstKnown, civB] },
      [civB]: secondKnown.includes(civA) ? second : { ...second, knownCivilizations: [...secondKnown, civA] },
    };
  }

  return wasKnown ? null : { civA, civB };
}

export function refreshKnownCivilizations(state: GameState, civId: string): void {
  syncCivilizationContactsFromVisibility(state, civId);
}

export function syncCivilizationContactsFromVisibility(
  state: GameState,
  civId: string,
): CivilizationContactTransition[] {
  if (!state.civilizations[civId]) return [];

  const contacts: CivilizationContactTransition[] = [];
  // One walk of the map answers the territory question for every unmet civilization; recording a contact changes
  // neither ownership nor visibility, so it stays valid for the whole loop.
  let visibleTerritoryOwners: Set<string> | undefined;
  const getVisibleTerritoryOwners = (): ReadonlySet<string> =>
    (visibleTerritoryOwners ??= getOwnersWithVisibleTerritory(state, civId));
  for (const otherId of Object.keys(state.civilizations)) {
    if (otherId === civId) continue;
    // #1934: a pair that already lists each other on both sides is one `recordCivilizationContact` would leave
    // untouched and report nothing for, so the evidence (a scan of the whole map at worst) cannot change anything.
    // Read through `state` each time: `recordCivilizationContact` replaces the civ records it changes.
    if (state.civilizations[civId]!.knownCivilizations?.includes(otherId)
      && state.civilizations[otherId]?.knownCivilizations?.includes(civId)) {
      continue;
    }
    if (hasMetCivilizationByCurrentEvidence(state, civId, otherId, getVisibleTerritoryOwners)) {
      const contact = recordCivilizationContact(state, civId, otherId);
      if (contact) contacts.push(contact);
    }
  }
  return contacts;
}

/**
 * `syncCivilizationContactsFromVisibility` for a state the caller does not own (the published
 * session state, #1996): returns the new state, or `state` itself when no contact was made.
 */
export function withCivilizationContactsFromVisibility(
  state: GameState,
  civId: string,
): { state: GameState; contacts: CivilizationContactTransition[] } {
  const next = { ...state };
  const contacts = syncCivilizationContactsFromVisibility(next, civId);
  return { state: next.civilizations === state.civilizations ? state : next, contacts };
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

function hasMetCivilizationByCurrentEvidence(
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

  if (viewer.diplomacy.atWarWith.includes(targetCivId)) return true;
  if (viewer.diplomacy.treaties.some(t => t.civA === targetCivId || t.civB === targetCivId)) return true;

  return hasCurrentVisibleEvidence(state, viewerCivId, targetCivId, visibleTerritoryOwners);
}
