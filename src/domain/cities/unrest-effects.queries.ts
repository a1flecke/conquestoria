/** What a city's own unrest level costs it. The causes of unrest, and its relief, are governance's. */
export interface CityUnrestLevel {
  readonly unrestLevel: 0 | 1 | 2;
  readonly productionDisabledTurns?: number;
}

export function getUnrestYieldMultiplier(city: CityUnrestLevel): number {
  if (city.unrestLevel === 2) return 0.5;
  if (city.unrestLevel === 1) return 0.75;
  return 1.0;
}

export function isCityProductionLocked(city: CityUnrestLevel): boolean {
  const disabledTurns = city.productionDisabledTurns ?? 0;
  return city.unrestLevel === 2 || (Number.isFinite(disabledTurns) && disabledTurns > 0);
}
