import { owned } from './owned-state';
import { expect } from 'vitest';
import type { GameState } from '@/core/types';
import {
  assignGovernor, canToggleGovernor, getGovernorAssignmentEligibility, isCityGoverned,
  moveGovernor, removeGovernor, GOVERNOR_REASSIGNMENT_LOCK_TURNS,
} from '@/domain/governance/governor.queries';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { fixtureValue } from './fixture-value';
import type { CorpusActionFamily, CorpusProbe } from './corpus-action-families';

/** Every empire with the offices that give it room for a governor. Left to chance, a 40-round world may hold none (#2308). */
function staffedEmpires(snapshot: GameState): GameState {
  const state = structuredClone(snapshot);
  for (const civ of Object.values(state.civilizations)) {
    const seat = civ.cities[0];
    if (civ.isEliminated || !seat) continue;
    const { buildings } = owned(state.cities, seat);
    for (const office of ['courthouse', 'regional_capital']) if (!buildings.includes(office)) buildings.push(office);
  }
  return state;
}

/** The empires ready to appoint a governor, and the same ones with an appointment to change. */
export function governorVariants(snapshot: GameState): GameState[] {
  const ready = staffedEmpires(snapshot);
  return [ready, governorVariant(ready)];
}

// Model a prior appointment whose commitment has just elapsed. Keep the
// campaign's actual governance load, including any other appointments.
function governorVariant(snapshot: GameState): GameState {
  let state = structuredClone(snapshot);
  if (state.turn < GOVERNOR_REASSIGNMENT_LOCK_TURNS) return state;
  for (const civ of Object.values(state.civilizations)) {
    if (civ.isEliminated) continue;
    for (const id of civ.cities) {
      const assigned = assignGovernor(state, civ.id, id);
      if (!assigned.ok) continue;
      state = assigned.state;
      owned(owned(state.civilizations, civ.id), 'governorAssignmentChangedTurn')[id] = state.turn - GOVERNOR_REASSIGNMENT_LOCK_TURNS;
      break;
    }
  }
  return state;
}

export const governors: CorpusActionFamily = {
  family: 'Governor assignment',
  probes(state, actorId) {
    const civ = fixtureValue(state.civilizations[actorId]);
    const probes: CorpusProbe[] = [];
    for (const city of Object.values(state.cities)) {
      const id = city.id;
      const eligible = getGovernorAssignmentEligibility(state, actorId, id);
      const removable = city.owner === actorId && isCityGoverned(state, id) && canToggleGovernor(state, actorId, id);
      const probe = (action: 'assign' | 'remove' | 'move', offered: boolean, to?: string): CorpusProbe => ({
        action, label: [actorId, action, id, to].join('/'), offered,
        execute() {
          const result = to ? moveGovernor(state, actorId, id, to)
            : action === 'assign' ? assignGovernor(state, actorId, id) : removeGovernor(state, actorId, id);
          if (!result.ok) {
            expect(result.state === state).toBe(true);
            if (action === 'assign' && !eligible.ok) expect(result.message).toBe(eligible.message);
          } else {
            expect(isCityGoverned(result.state, id)).toBe(action === 'assign');
            expect(canToggleGovernor(result.state, actorId, id)).toBe(false);
            if (to) {
              expect(isCityGoverned(result.state, to)).toBe(true);
              expect(canToggleGovernor(result.state, actorId, to)).toBe(false);
            }
          }
          return { ok: result.ok, state: result.state, reason: result.message };
        },
      });
      probes.push(probe('assign', eligible.ok), probe('remove', removable));
      if (!civ.governorAssignments?.[id]) continue;
      // Moving frees the old slot before the destination checks capacity.
      const freed = deepFreeze(removeGovernor(state, actorId, id).state);
      for (const to of Object.keys(state.cities)) {
        probes.push(probe('move', removable && getGovernorAssignmentEligibility(freed, actorId, to).ok, to));
      }
    }
    return probes;
  },
};
