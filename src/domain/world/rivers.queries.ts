import type { HexCoord } from '@/kernel/hex';
import type { ResourceYield } from '@/core/types/resources';
import type { GameMap } from './world.types';

export function getRiverYieldBonus(hasRiver: boolean): ResourceYield {
  if (hasRiver) {
    return { food: 0, production: 0, gold: 1, science: 0 };
  }
  return { food: 0, production: 0, gold: 0, science: 0 };
}

export function getRiverDefensePenalty(crossingRiver: boolean): number {
  return crossingRiver ? -0.2 : 0;
}

export function isRiverBetween(
  map: GameMap,
  from: HexCoord,
  to: HexCoord,
): boolean {
  // Compared by number: a path search asks this for every step, and a hex key is a new string each time (#1934).
  return (map.rivers).some(
    ({ from: a, to: b }) =>
      (a.q === from.q && a.r === from.r && b.q === to.q && b.r === to.r) ||
      (a.q === to.q && a.r === to.r && b.q === from.q && b.r === from.r),
  );
}
