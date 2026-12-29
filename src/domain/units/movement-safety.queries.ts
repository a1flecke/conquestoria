import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { HexCoord } from '@/kernel/hex';
import { isMinorCivAtWar } from '@/domain/civs';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getVisibility } from '@/domain/visibility';
import { mapDistance } from '@/kernel/hex-utils';
import { isAlwaysHostilePair } from '@/kernel/owner-kind';

function getVisibleHostileUnits(state: GameState, viewerId: string): Unit[] {
  const viewer = state.civilizations[viewerId];
  if (!viewer || viewer.isEliminated) {
    return [];
  }

  return Object.values(state.units).filter(unit =>
    !unit.transportId
    && !unit.airBase
    && !(typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))
    && isUnitHostileToCiv(state, viewerId, unit.owner)
    && getVisibility(viewer.visibility, unit.position) === 'visible',
  );
}

function isUnitHostileToCiv(state: GameState, viewerId: string, unitOwnerId: string): boolean {
  if (unitOwnerId === viewerId) {
    return false;
  }

  if (isAlwaysHostilePair(viewerId, unitOwnerId)) {
    return true;
  }

  const viewer = state.civilizations[viewerId];
  if (!viewer || viewer.isEliminated) {
    return false;
  }

  if (unitOwnerId.startsWith('mc-')) {
    return isMinorCivAtWar(state, viewerId, unitOwnerId);
  }

  const owner = state.civilizations[unitOwnerId];
  if (!owner || owner.isEliminated) {
    return false;
  }

  if (owner.breakaway?.originOwnerId === viewerId) {
    return true;
  }

  return viewer.diplomacy.atWarWith.includes(unitOwnerId) || owner.diplomacy.atWarWith.includes(viewerId);
}

export function isThreatenedByVisibleHostiles(state: GameState, viewerId: string, coord: HexCoord): boolean {
  return getVisibleHostileUnits(state, viewerId).some(hostile => {
    const baseMovement = UNIT_DEFINITIONS[hostile.type].movementPoints;
    return mapDistance(state.map, hostile.position, coord) <= baseMovement;
  });
}
