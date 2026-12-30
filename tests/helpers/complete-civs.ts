import type { GameState } from '@/core/types';
import { fillMissingCivFields } from '@/engine/persistence/migrations/steps/legacy-main-fixups';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';

/**
 * Gives a hand-built fixture the collections and civilization fields every real game has, so a test states only what
 * it is about. Fills in place (tests keep their references) and only what is missing.
 */
export function completeCivs<T extends GameState>(state: T): T {
  const ids = Object.keys(state.civilizations ?? {});
  const filled = fillMissingCivFields(state);
  for (const [key, value] of Object.entries(filled)) {
    if ((state as Record<string, unknown>)[key] === undefined) Object.assign(state, { [key]: value });
  }
  for (const [id, civ] of Object.entries(filled.civilizations ?? {})) {
    // Fog is what a test is often about, so an omitted `visibility` stays omitted.
    const { visibility: _visibility, ...rest } = civ;
    const vassalage = civ.diplomacy.vassalage ?? createDiplomacyState(ids, id, 0).vassalage;
    Object.assign(state.civilizations[id]!, rest, { diplomacy: { ...civ.diplomacy, vassalage } });
  }
  for (const key of ['cities', 'minorCivs'] as const) {
    for (const [id, value] of Object.entries(filled[key])) Object.assign(state[key][id]!, value);
  }
  return state;
}
