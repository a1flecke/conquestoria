import type { CivBonusEffect } from '@/domain/civs';
import type { GameState } from '@/core/types';
import type { UnitType } from '@/core/types/unit-type';
import { resolveCivDefinition } from '@/domain/civs';
import { UNIT_CLASS_BY_TYPE, UNIT_DEFINITIONS } from '@/domain/roster';

const VIKING_MOBILITY_UNITS = new Set<UnitType>(['scout', 'warrior', 'archer', 'swordsman']);

/** The civ bonus every created unit of `type` carries (Viking raiders' +1), whatever made it. */
export function getCreationMovementBonus(type: UnitType, bonusEffect?: CivBonusEffect): number {
  return bonusEffect?.type === 'naval_raiding' && VIKING_MOBILITY_UNITS.has(type) ? bonusEffect.movementBonus : 0;
}

/**
 * The persistent `Unit.movementBonus` a unit of `unitType` trained by `civId` right now is given: the creation
 * bonus plus the owner's naval wonder and tech, Mongolia's mounted bonus and the air tech. One definition for
 * production (`completeUnitProduction`) and for an in-place upgrade, which changes the type the bonus depends on.
 */
export function getTrainedMovementBonus(state: GameState, civId: string, unitType: UnitType): number {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return 0;
  const bonusEffect = resolveCivDefinition(state, civ.civType)?.bonusEffect;
  const domain = UNIT_DEFINITIONS[unitType].domain;
  const completed = civ.techState.completed;
  let bonus = getCreationMovementBonus(unitType, bonusEffect);
  if (domain === 'naval') {
    if (state.completedLegendaryWonders?.['navigators-compass']?.ownerId === civId) bonus += 1;
    if (completed.includes('trade-winds')) bonus += 1;
  }
  // Mongolia "Horse Lords" / the custom Expansionist trait (#1692 A2).
  if (bonusEffect?.type === 'mounted_movement' && UNIT_CLASS_BY_TYPE[unitType].includes('mounted')) {
    bonus += bonusEffect.bonus;
  }
  if (domain === 'air' && completed.includes('private-spaceflight')) bonus += 1;
  return bonus;
}
