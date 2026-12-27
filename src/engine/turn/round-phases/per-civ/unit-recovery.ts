import { published } from '@/kernel/event-bus';
import type { WorkingState } from '@/core/working-state';
import type { GameState } from '@/core/types';
import { EventBus } from '@/kernel/event-bus';
import { resetUnitTurn } from '@/systems/unit-lifecycle';
import { healUnitForTurn } from '@/systems/unit-modifier-system';
import { applyGeneTherapyRecharge } from '@/systems/gene-therapy-system';
import { retireGeneralsAtTurnEnd } from '@/systems/great-general-system';
import type { CivTurn } from './types';

/**
 * The state with the civ's wounded units healed. Runs BEFORE movement is reset because
 * healing checks `hasMoved`/`hasActed`.
 */
export function healCivUnits(newState: GameState, turn: CivTurn): GameState {
  const units: WorkingState['units'] = { ...newState.units };
  for (const unitId of turn.civ.units) {
    const unit = newState.units[unitId];
    if (unit) units[unitId] = healUnitForTurn(newState, unit);
  }
  return { ...newState, units };
}

/**
 * Gene-therapy recharge for units that rested, then retirement of Generals that spent their charges.
 */
export function recoverUnitsAtTurnEnd(state: GameState, turn: CivTurn, bus: EventBus): GameState {
  let newState = state;
  const { civId, unitIdsAtTurnStart } = turn;

  // Reset geneTherapyReady cooldown for units that rested a full turn in a friendly city
  newState = applyGeneTherapyRecharge(newState, civId, unitIdsAtTurnStart);

  // #544 MR4 contract §21: retire any General who has spent all 3
  // Command Charges, before resetting movement for this civ's remaining
  // units -- the General "remains for rest of owner turn" (already true,
  // nothing removed it earlier this round) and "retires at end of turn"
  // (this is that end-of-turn point). bus is passed through so the
  // retirement notification actually reaches the player.
  newState = published(bus, retireGeneralsAtTurnEnd(newState, civId));
  return newState;
}

/**
 * Restores every unit's movement for the new turn; a committed caravan stays put.
 */
export function resetCivUnitMovement(newState: GameState, turn: CivTurn): GameState {
  const { civ } = turn;
  const units: WorkingState['units'] = { ...newState.units };

  // Reset unit movement
  for (const unitId of civ.units) {
    const unit = newState.units[unitId];
    if (unit) {
      let reset = resetUnitTurn(unit);
      // #1502 MR05: a committed trader keeps its one real per-round allowance — the automated
      // runner spends it walking the route — but stays flagged as acted so it never appears in
      // unmoved-unit cycling and cannot also be moved by hand in the same round.
      if (reset.committedToRouteId) {
        reset = { ...reset, hasActed: true };
      }
      units[unitId] = reset;
    }
  }
  return { ...newState, units };
}
