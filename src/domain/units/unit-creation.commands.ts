import type { CivBonusEffect } from '@/domain/civs';
import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { UnitType } from '@/core/types/unit-type';
import type { HexCoord } from '@/kernel/hex';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import type { IdCounters } from '@/kernel/ids';
import type { Draft } from '@/kernel/immutability';
import { getCreationMovementBonus, getTrainedMovementBonus } from './movement-bonus.queries';

export function createUnit(
  type: UnitType,
  owner: string,
  position: HexCoord,
  counters: Draft<IdCounters>,
  bonusEffect?: CivBonusEffect,
): Draft<Unit> {
  const movementBonus = getCreationMovementBonus(type, bonusEffect);
  const definition = UNIT_DEFINITIONS[type];
  return {
    id: `unit-${counters.nextUnitId++}`,
    type,
    owner,
    position: { ...position },
    movementPointsLeft: UNIT_DEFINITIONS[type].movementPoints + movementBonus,
    movementBonus: movementBonus || undefined,
    health: 100,
    experience: 0,
    hasMoved: false,
    hasActed: false,
    chargesRemaining: type === 'worker' ? 2 : undefined,
    isResting: false,
    cargoUnitIds: definition.cargoCapacity !== undefined ? [] : undefined,
  };
}

/**
 * A unit given to a civilization outside its city queue (a village recruit, a quest reward, a city-state's gift):
 * `createUnit` plus the movement bonus the civ would train it with, so a gift is never a lesser unit.
 */
export function createUnitForCiv(
  state: GameState,
  type: UnitType,
  civId: string,
  position: HexCoord,
  counters: Draft<IdCounters>,
): Draft<Unit> {
  const unit = createUnit(type, civId, position, counters);
  const movementBonus = getTrainedMovementBonus(state, civId, type);
  return { ...unit, movementPointsLeft: unit.movementPointsLeft + movementBonus, movementBonus: movementBonus || undefined };
}
