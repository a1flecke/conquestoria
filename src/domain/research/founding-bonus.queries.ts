import { TECH_YIELD_MODIFIERS } from './tech-yield-definitions.catalog';

/** Food bonus applied once at city-founding time (not a per-turn yield). */
export function getFoundingBonusFood(completedTechs: readonly string[]): number {
  const techSet = new Set(completedTechs);
  let bonus = 0;

  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'foundingBonus') continue;
    if (!techSet.has(modifier.techId)) continue;
    bonus += modifier.effect.food;
  }

  return bonus;
}

/** Production bonus applied once at city-founding time (not a per-turn yield). */
export function getFoundingBonusProduction(completedTechs: readonly string[], isForeignLandmass: boolean): number {
  const techSet = new Set(completedTechs);
  let bonus = 0;

  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'foundingProductionBonus') continue;
    if (!techSet.has(modifier.techId)) continue;
    if (modifier.effect.foreignLandmassOnly && !isForeignLandmass) continue;
    bonus += modifier.effect.production;
  }

  return bonus;
}
