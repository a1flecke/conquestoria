import type { CivBonusEffect } from '@/domain/civs';
import type { City } from './city.types';

/**
 * The food a city must bank to grow. India "Subcontinent" (#1692 A9) needs less; `city.foodNeeded` stays the
 * unreduced base so a captured city simply uses its new owner's rule.
 */
export function getCityGrowthThreshold(city: Pick<City, 'foodNeeded'>, bonusEffect: CivBonusEffect | undefined): number {
  if (bonusEffect?.type !== 'faster_growth') return city.foodNeeded;
  return Math.max(1, Math.floor(city.foodNeeded * bonusEffect.foodReduction));
}
