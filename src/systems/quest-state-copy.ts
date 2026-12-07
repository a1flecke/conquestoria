import type { GameState, MinorCivState } from '@/core/types';

/**
 * A copy of the state in which one major civilization's quest records with one city-state can be written without
 * touching the input (#1934). It copies exactly what a quest transition writes, so everything else is shared:
 *
 * - the state itself and `idCounters` (a new quest id, a reward unit's id);
 * - the major civilization (`gold`; `units`, `techState` are replaced, never mutated);
 * - the city-state and its quest records: `activeQuests`, `chainStatusByCiv`, `questCooldownUntilByCiv`,
 *   `lastNotifiedStatusByCiv` and `diplomacy.relationships`.
 *
 * A record the city-state does not have stays absent. Anything else a transition changes (a reward unit in `units`,
 * a quest's own fields) it replaces with a new object. A whole-state `structuredClone` here cost three copies of the
 * world for every AI gift that completed a quest.
 */
export function withWritableQuestRecords(state: GameState, majorCivId: string, minorCivId: string): GameState {
  const next: GameState = { ...state };
  if (state.idCounters) next.idCounters = { ...state.idCounters };
  const civ = state.civilizations[majorCivId];
  if (civ) next.civilizations = { ...state.civilizations, [majorCivId]: { ...civ } };
  const minorCiv = state.minorCivs[minorCivId];
  if (minorCiv) next.minorCivs = { ...state.minorCivs, [minorCivId]: writableQuestRecords(minorCiv) };
  return next;
}

function writableQuestRecords(minorCiv: MinorCivState): MinorCivState {
  const copy: MinorCivState = { ...minorCiv };
  if (minorCiv.activeQuests) copy.activeQuests = { ...minorCiv.activeQuests };
  if (minorCiv.chainStatusByCiv) copy.chainStatusByCiv = { ...minorCiv.chainStatusByCiv };
  if (minorCiv.questCooldownUntilByCiv) copy.questCooldownUntilByCiv = { ...minorCiv.questCooldownUntilByCiv };
  if (minorCiv.lastNotifiedStatusByCiv) copy.lastNotifiedStatusByCiv = { ...minorCiv.lastNotifiedStatusByCiv };
  if (minorCiv.diplomacy) {
    copy.diplomacy = { ...minorCiv.diplomacy };
    if (minorCiv.diplomacy.relationships) copy.diplomacy.relationships = { ...minorCiv.diplomacy.relationships };
  }
  return copy;
}
