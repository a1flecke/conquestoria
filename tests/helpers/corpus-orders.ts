import { workingStateOf } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { owned } from './owned-state';
import { expect } from 'vitest';
import type { GameState } from '@/core/types';
import { grantFreeTech } from '@/domain/research/research.commands';
import { resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { settleTechsCompletedSince } from '@/domain/cities/tech-completion.commands';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { applyRestOrder } from '@/domain/units/rest.commands';
import { getRestActionAvailability } from '@/domain/units/rest.queries';
import { demandTribute, getTributeDemandEligibility, TRIBUTE_MIN_ERA } from '@/domain/diplomacy/diplomacy-tribute.commands';
import { applyDiplomaticAction, resolveDiplomaticAction } from '@/domain/diplomacy/diplomacy.commands';
import { assertGameStateInvariants } from './game-state-invariants';
import type { CorpusActionFamily } from './corpus-action-families';

export const restOrder: CorpusActionFamily = {
  family: 'Rest order',
  probes(state, actorId) {
    // Exercise each seat's own units, plus stale selections from every other owner on the active seat.
    const seat = actorId === state.currentPlayer ? state : deepFreeze({ ...state, currentPlayer: actorId });
    return Object.values(seat.units)
      .filter(unit => actorId === state.currentPlayer || unit.owner === actorId)
      .map(unit => {
        const offer = unit.owner === actorId ? getRestActionAvailability(unit) : { available: false };
        return {
          label: `${actorId} rests ${unit.owner}/${unit.id}`,
          offered: offer.available,
          execute() {
            const result = applyRestOrder(seat, unit.id);
            if (!result.ok) {
              expect(result.state === seat).toBe(true);
              expect(result.reason).toBe(offer.reason);
              return result;
            }
            expect(result.state.units[unit.id]).toEqual({
              ...unit, isResting: true, hasActed: true, movementPointsLeft: 0,
            });
            const resting = deepFreeze(result.state);
            const repeat = applyRestOrder(resting, unit.id);
            expect(repeat.ok).toBe(false);
            expect(repeat.state === resting).toBe(true);
            return result;
          },
        };
      });
  },
};

// All four campaigns stop before the tribute era. Advance research alone so the
// generated armies, diplomacy and actual viewer knowledge still decide the offer.
export function tributeEraVariant(snapshot: GameState): GameState {
  return researchEraVariant(snapshot, TRIBUTE_MIN_ERA);
}

export function researchEraVariant(snapshot: GameState, minEra: number): GameState {
  let state = structuredClone(snapshot);
  for (const id of Object.keys(state.civilizations)) {
    const civ = owned(state.civilizations, id);
    if (civ.isEliminated || resolveCivilizationEra(civ.techState.completed) >= minEra) continue;
    const before = civ.techState.completed;
    // Free grants skip active research. Leaving a prerequisite in progress
    // can exhaust the entire available tree before reaching the target era.
    civ.techState = { ...civ.techState, currentResearch: null, researchProgress: 0 };
    while (resolveCivilizationEra(civ.techState.completed) < minEra) {
      const grant = grantFreeTech(civ.techState);
      if (!grant.grantedTech) throw new Error(`Cannot advance ${id} to era ${minEra}`);
      civ.techState = draftOf(grant.state);
    }
    state = settleTechsCompletedSince(before, state, id).state;
  }
  return state;
}

// #1934: whether a snapshot holds a wounded unit that has not acted is the campaign's chance, and an AI change that kept
// its units out of fights left all sixteen without one. Wound one unit of each major civ, so the generated supply,
// position and seat still decide the offer, as the tribute variant leaves the offer to the armies.
export function woundedVariant(snapshot: GameState): GameState {
  const state = workingStateOf(snapshot);
  for (const civ of Object.values(state.civilizations)) {
    if (civ.isEliminated) continue;
    const unit = [...civ.units].sort().map(id => state.units[id]).find(candidate => candidate && !candidate.transportId);
    if (unit) state.units[unit.id] = { ...unit, health: Math.min(unit.health, 60) };
  }
  return state;
}

export const tributeDemand: CorpusActionFamily = {
  family: 'Tribute demand',
  probes: (state, actorId) => Object.keys(state.civilizations).map(targetId => {
    const preview = resolveDiplomaticAction(state, actorId, targetId, 'demand_tribute');
    return {
      label: `${actorId} demands tribute from ${targetId}`,
      offered: preview.ok,
      execute() {
        // The public action may immediately resolve an AI response. Check the pending
        // request independently through the lower-level executor on the same snapshot.
        const action = applyDiplomaticAction(state, actorId, targetId, 'demand_tribute');
        if (!action.ok) {
          expect(action.state === state).toBe(true);
          if (!preview.ok) expect(action.reason).toBe(preview.reason);
        }
        const eligibility = getTributeDemandEligibility(state, actorId, targetId);
        const demand = demandTribute(state, actorId, targetId);
        expect(demand.ok).toBe(preview.ok);
        expect(demand.ok).toBe(eligibility.ok);
        if (!demand.ok) {
          expect(demand.state === state).toBe(true);
          if (!eligibility.ok) expect(demand.reason).toBe(eligibility.reason);
        } else {
          expect(demand.request).toMatchObject({ type: 'tribute', fromCivId: actorId, toCivId: targetId });
          expect(demand.state.pendingDiplomacyRequests).toContainEqual(demand.request);
          if (eligibility.ok) expect(demand.request.tribute).toEqual(eligibility.terms);
          assertGameStateInvariants(demand.state, 'pending tribute');
          const pending = deepFreeze(demand.state);
          const repeat = demandTribute(pending, actorId, targetId);
          expect(repeat.ok).toBe(false);
          expect(repeat.state === pending).toBe(true);
        }
        return action;
      },
    };
  }),
};
