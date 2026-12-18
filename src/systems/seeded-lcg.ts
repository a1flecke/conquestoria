import { requireIndex } from '@/systems/record-entry';
// Shared seeded LCG — no Math.random() per project rules.
export function seededLcg(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = Math.imul(1664525, s) + 1013904223;
    return (s >>> 0) / 0xffffffff;
  };
}

export function weightedPick<T>(items: T[], weights: number[], rng: () => number): T {
  const total = weights.reduce((a, b) => a + b, 0);
  let roll = rng() * total;
  for (let i = 0; i < items.length; i++) {
    roll -= requireIndex(weights, i);
    if (roll <= 0) return requireIndex(items, i);
  }
  return requireIndex(items, items.length - 1);
}
