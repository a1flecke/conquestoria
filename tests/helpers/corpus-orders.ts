import { expect } from 'vitest';
import type { GameState } from '@/core/types';
import { deepFreeze } from '@/systems/published-state-freeze';
import { applyRestOrder, getRestActionAvailability } from '@/systems/supply-combat';
import { demandTribute, getTributeDemandEligibility } from '@/systems/diplomacy-tribute';
import { assertGameStateInvariants } from './game-state-invariants';

/** Each command starts from the same frozen campaign. A refusal must return that exact input. */
export function checkCorpusOrders(snapshot: GameState, context: string): void {
  const state = deepFreeze(structuredClone(snapshot));
  const ids = Object.keys(state.civilizations);
  expect(ids.length, context).toBeGreaterThan(1);
  for (const actor of ids) {
    for (const target of ids) {
      const label = `${context} tribute ${actor} -> ${target}`;
      const offer = getTributeDemandEligibility(state, actor, target);
      const result = demandTribute(state, actor, target);
      expect(result.ok, label).toBe(offer.ok);
      if (!result.ok) {
        expect(result.state === state, label).toBe(true);
        if (!offer.ok) expect(result.reason, label).toBe(offer.reason);
        continue;
      }
      expect(result.request, label).toMatchObject({ type: 'tribute', fromCivId: actor, toCivId: target });
      expect(result.state.pendingDiplomacyRequests, label).toContainEqual(result.request);
      if (offer.ok) expect(result.request.tribute, label).toEqual(offer.terms);
      assertGameStateInvariants(result.state, label);
      const pending = deepFreeze(result.state);
      const duplicate = demandTribute(pending, actor, target);
      expect(duplicate.ok, label).toBe(false);
      expect(duplicate.state === pending, label).toBe(true);
    }
  }

  const units = Object.values(state.units);
  expect(units.length, context).toBeGreaterThan(0);
  for (const unit of units) {
    const label = `${context} rest ${state.currentPlayer} -> ${unit.owner}/${unit.id}`;
    const offer = unit.owner === state.currentPlayer ? getRestActionAvailability(unit) : { available: false };
    const result = applyRestOrder(state, unit.id);
    expect(result.ok, label).toBe(offer.available);
    if (!result.ok) {
      expect(result.reason, label).toBe(offer.reason);
      expect(result.state === state, label).toBe(true);
      continue;
    }
    expect(result.state.units[unit.id], label).toEqual({
      ...unit, isResting: true, hasActed: true, movementPointsLeft: 0,
    });
    assertGameStateInvariants(result.state, label);
    const resting = deepFreeze(result.state);
    expect(applyRestOrder(resting, unit.id).state === resting, label).toBe(true);
  }
}
