import type { GameState } from '@/core/types';
import { fillMissingCivFields } from '@/engine/persistence/migrations/steps/legacy-main-fixups';
import { createDiplomacyState } from '@/systems/diplomacy-state';

/**
 * Gives a hand-built fixture's civilizations the fields every real one has, so a test states only what it is about.
 * Fills in place and only what is missing.
 */
export function completeCivs<T extends GameState>(state: T): T {
  const ids = Object.keys(state.civilizations ?? {});
  const filledState = fillMissingCivFields(state);
  for (const [id, filled] of Object.entries(filledState.civilizations ?? {})) {
    // Fog is what a test is often about, so an omitted `visibility` stays omitted.
    const { visibility: _visibility, ...rest } = filled;
    const vassalage = filled.diplomacy.vassalage ?? createDiplomacyState(ids, id, 0).vassalage;
    Object.assign(state.civilizations[id]!, rest, { diplomacy: { ...filled.diplomacy, vassalage } });
  }
  for (const [id, filled] of Object.entries(filledState.minorCivs ?? {})) {
    Object.assign(state.minorCivs[id]!, { diplomacy: filled.diplomacy });
  }
  return state;
}
