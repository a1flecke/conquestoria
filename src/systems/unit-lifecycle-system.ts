import { announced, publish, type EventBus } from '@/kernel/event-bus';
import type { GameState, Unit } from '@/core/types';
import {
  civilizationLivenessTransitionEvents,
  reconcileCivilizationLiveness,
} from '@/systems/civilization-elimination-system';
import { getUnmovedUnits, removeUnits } from '@/domain/units';
import { getCivilizationLiveness, withUnit } from '@/domain/civs';

export function skipUnitForTurn(unit: Unit): Unit {
  return {
    ...unit,
    movementPointsLeft: 0,
    isResting: false,
    skippedTurn: true,
  };
}

export function skipUnitInState(state: GameState, civId: string, unitId: string): GameState {
  const unit = state.units[unitId];
  if (!unit || unit.owner !== civId) {
    return state;
  }

  return withUnit(state, skipUnitForTurn(unit));
}

export function removePlayerUnitFromState(
  state: GameState,
  civId: string,
  unitId: string,
  bus?: EventBus,
): GameState {
  const unit = state.units[unitId];
  const civ = state.civilizations[civId];
  if (!unit || unit.owner !== civId || !civ) {
    return state;
  }

  // #1198: one canonical removal owns the cascade (cargo, air wing, manifests, spy record, trade route).
  // Liveness is reconciled here because disbanding is the whole transition.
  const removal = announced(bus, removeUnits(state, [unitId], { reason: 'disbanded' }));
  const liveness = reconcileCivilizationLiveness(state, removal.state);
  publish(bus, civilizationLivenessTransitionEvents(liveness));
  return liveness.state;
}

/**
 * Pure read-only projection of disband consequences (cascade removals and elimination risk)
 * for confirmation UI without exposing a state-returning mutator to controllers (#2467).
 */
export function previewPlayerUnitDisband(
  state: GameState,
  civId: string,
  unitId: string,
): { readonly eliminatesCiv: boolean; readonly alsoRemovedUnitIds: readonly string[] } {
  const preview = removePlayerUnitFromState(state, civId, unitId);
  const before = getCivilizationLiveness(state, civId);
  const after = getCivilizationLiveness(preview, civId);
  const alsoRemovedUnitIds = Object.values(state.units)
    .filter(candidate => candidate.id !== unitId && candidate.owner === civId && !preview.units[candidate.id])
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(candidate => candidate.id);
  return {
    eliminatesCiv: before.living && !after.living,
    alsoRemovedUnitIds,
  };
}

export function getUnmovedUnitsForEndTurn(state: GameState, civId: string): Unit[] {
  if (!state.civilizations[civId]) {
    return [];
  }

  return getUnmovedUnits(state.units, civId);
}

export function fortifyUnitInState(state: GameState, civId: string, unitId: string): GameState {
  const unit = state.units[unitId];
  if (!unit || unit.owner !== civId) {
    return state;
  }

  return withUnit(state, {
        ...unit,
        isFortified: true,
        hasActed: true,
        movementPointsLeft: 0,
      });
}

export function unfortifyUnitInState(state: GameState, civId: string, unitId: string): GameState {
  const unit = state.units[unitId];
  if (!unit || unit.owner !== civId) {
    return state;
  }

  const { isFortified: _removed, ...rest } = unit;
  return withUnit(state, rest);
}
