import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { UnitType } from '@/core/types/unit-type';
import { getActiveNationalProjectsForCiv } from '@/domain/cities';
import { getNetworkUnitVisionBonus } from '@/domain/networks';
import { UNIT_CLASS_BY_TYPE, UNIT_MODIFIERS } from '@/domain/roster';
import { type ActiveNationalProject, sourceIsActive } from './unit-modifiers.queries';

/**
 * The extra sight `civId`'s techs, national projects and network give each of its units. Every `updateVisibility` call
 * for a civ in play passes this: a call that leaves a source out fogs what that source had revealed.
 */
export function createUnitVisionBonus(state: GameState, civId: string): (unit: Unit) => number {
  const completedTechs = state.civilizations[civId]?.techState.completed ?? [];
  const activeNationalProjects = getActiveNationalProjectsForCiv(state, civId);
  return unit => getVisionBonus(unit.type, completedTechs, activeNationalProjects)
    + getNetworkUnitVisionBonus(state, unit.id);
}

export function getVisionBonus(
  unitType: UnitType,
  completedTechs: readonly string[],
  activeNationalProjects: ActiveNationalProject[],
): number {
  let bonus = 0;
  const classes = UNIT_CLASS_BY_TYPE[unitType];

  for (const modifier of UNIT_MODIFIERS) {
    if (modifier.effect !== 'vision') continue;

    const scale = sourceIsActive(modifier.source, completedTechs, activeNationalProjects);
    if (scale === undefined) continue;

    if (modifier.unitTypes) {
      if (!modifier.unitTypes.includes(unitType)) continue;
    } else if (modifier.appliesTo) {
      if (!modifier.appliesTo.some(c => classes.includes(c))) continue;
    }

    bonus += Math.floor(modifier.value * scale);
  }

  return bonus;
}
