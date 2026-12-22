import { requireIndex } from '@/systems/record-entry';

/** Picks one item with probability proportional to its weight, from one draw of `rng`. */
export function weightedPick<T>(items: T[], weights: number[], rng: () => number): T {
  const total = weights.reduce((a, b) => a + b, 0);
  let roll = rng() * total;
  for (let i = 0; i < items.length; i++) {
    roll -= requireIndex(weights, i);
    if (roll <= 0) return requireIndex(items, i);
  }
  return requireIndex(items, items.length - 1);
}
