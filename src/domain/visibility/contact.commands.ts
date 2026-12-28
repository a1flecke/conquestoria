import type { GameState } from '@/core/types';
import { hasMetCivilizationByCurrentEvidence } from './contact.queries';
import { getOwnersWithVisibleTerritory } from './viewer-intel.queries';

export interface CivilizationContactTransition {
  civA: string;
  civB: string;
}

/** `state` with `civA` and `civB` knowing each other, and the contact when it is a new one. */
export function withCivilizationContact(
  state: GameState,
  civA: string,
  civB: string,
): { state: GameState; contact: CivilizationContactTransition | null } {
  if (civA === civB) return { state, contact: null };
  const first = state.civilizations[civA];
  const second = state.civilizations[civB];
  if (!first || !second) return { state, contact: null };

  const firstKnown = first.knownCivilizations ?? [];
  const secondKnown = second.knownCivilizations ?? [];
  const wasKnown = firstKnown.includes(civB) || secondKnown.includes(civA);
  if (firstKnown.includes(civB) && secondKnown.includes(civA)) return { state, contact: null };

  return {
    state: {
      ...state,
      civilizations: {
        ...state.civilizations,
        [civA]: firstKnown.includes(civB) ? first : { ...first, knownCivilizations: [...firstKnown, civB] },
        [civB]: secondKnown.includes(civA) ? second : { ...second, knownCivilizations: [...secondKnown, civA] },
      },
    },
    contact: wasKnown ? null : { civA, civB },
  };
}

/** `state` with every contact `civId`'s current view supports, or `state` itself when there is none to add. */
export function withCivilizationContactsFromVisibility(
  state: GameState,
  civId: string,
): { state: GameState; contacts: CivilizationContactTransition[] } {
  if (!state.civilizations[civId]) return { state, contacts: [] };

  const contacts: CivilizationContactTransition[] = [];
  let next = state;
  // One walk of the map answers the territory question for every unmet civilization; recording a contact changes
  // neither ownership nor visibility, so it stays valid for the whole loop.
  let visibleTerritoryOwners: Set<string> | undefined;
  const getVisibleTerritoryOwners = (): ReadonlySet<string> =>
    (visibleTerritoryOwners ??= getOwnersWithVisibleTerritory(state, civId));
  for (const otherId of Object.keys(state.civilizations)) {
    if (otherId === civId) continue;
    // #1934: a pair that already lists each other on both sides has nothing to record, so the evidence (a scan of the
    // whole map at worst) cannot change anything. Read through `next`: a recorded contact replaces the civ records.
    if (next.civilizations[civId]?.knownCivilizations?.includes(otherId)
      && next.civilizations[otherId]?.knownCivilizations?.includes(civId)) {
      continue;
    }
    if (hasMetCivilizationByCurrentEvidence(next, civId, otherId, getVisibleTerritoryOwners)) {
      const recorded = withCivilizationContact(next, civId, otherId);
      next = recorded.state;
      if (recorded.contact) contacts.push(recorded.contact);
    }
  }
  return { state: next, contacts };
}
