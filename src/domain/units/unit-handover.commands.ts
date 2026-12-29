import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { UnitType } from '@/core/types/unit-type';
import { getTrainedMovementBonus } from './movement-bonus.queries';

/**
 * `unit` handed to `ownerId` (a capture, a secession, a reabsorption), optionally as another type: the bonus is
 * the new owner's for that type, since every source of it (civ trait, wonder, tech) belongs to an owner. An owner
 * with no civilization record keeps the unit's bonus as it was.
 */
export function withNewOwner(state: GameState, unit: Unit, ownerId: string, type: UnitType = unit.type): Unit {
  if (!state.civilizations[ownerId]) return { ...unit, owner: ownerId, type };
  const movementBonus = getTrainedMovementBonus(state, ownerId, type);
  return { ...unit, owner: ownerId, type, movementBonus: movementBonus || undefined };
}
