/**
 * The seeded number generators, in the kernel so any layer may draw from them (#2056). Simulation code asks
 * `createSimulationRng` (`simulation-rng.ts`) for a stream instead of seeding one of these itself.
 */
import { rolling31Signed } from '@/kernel/deterministic-hash';

// Simple seeded PRNG (mulberry32)
export function createRng(seed: string): () => number {
  let h = rolling31Signed(seed);
  return () => {
    h |= 0; h = h + 0x6D2B79F5 | 0;
    let t = Math.imul(h ^ h >>> 15, 1 | h);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// Shared seeded LCG — no Math.random() per project rules.
export function seededLcg(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = Math.imul(1664525, s) + 1013904223;
    return (s >>> 0) / 0xffffffff;
  };
}

/**
 * The Lehmer (48271, mod 2^31-1) stream behind combat, city assaults, beasts and barbarian camps. Its recurrence is
 * not `seededLcg`'s: exchanging the two would change every outcome drawn from it.
 */
export function lehmerRng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 48271) % 2147483647;
    return s / 2147483647;
  };
}
