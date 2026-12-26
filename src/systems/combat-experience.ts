/** How much XP a kill is worth (#2345), for the unit and, separately, for Great General progress. */
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';

type DefinedUnitType = keyof typeof UNIT_DEFINITIONS;

/** #2345: XP for a defeated fighter is measured against the winner, so a rank costs the same in every era. */
export const VETERANCY_XP_EVEN_FIGHT = 10;
export const VETERANCY_XP_MIN = 2;
export const VETERANCY_XP_MAX = 25;
const VETERANCY_XP_NON_COMBATANT = 3;

/** Base strengths only: terrain and bonuses do not change what a kill is worth. */
export function baseVeterancyExperience(victorType: DefinedUnitType, defeatedType: DefinedUnitType): number {
  const defeatedStrength = UNIT_DEFINITIONS[defeatedType].strength;
  if (defeatedStrength <= 0) return VETERANCY_XP_NON_COMBATANT;
  const victorStrength = UNIT_DEFINITIONS[victorType].strength;
  if (victorStrength <= 0) return VETERANCY_XP_EVEN_FIGHT;
  const relative = Math.round(VETERANCY_XP_EVEN_FIGHT * defeatedStrength / victorStrength);
  return Math.min(VETERANCY_XP_MAX, Math.max(VETERANCY_XP_MIN, relative));
}

/**
 * The XP that Great General progress is measured in: it grows with the defeated unit's own strength,
 * deliberately not with the fight's difficulty, so #2345 left General pacing unchanged.
 */
export function generalProgressExperience(defeatedType: DefinedUnitType, surpriseExperience: number): number {
  const strength = UNIT_DEFINITIONS[defeatedType].strength;
  const base = strength > 0 ? Math.max(8, Math.round(strength * 0.8)) : VETERANCY_XP_NON_COMBATANT;
  const safeSurprise = Number.isFinite(surpriseExperience) ? Math.max(0, surpriseExperience) : 0;
  return base + safeSurprise;
}
