/**
 * The seeded number generators, in the kernel so any layer may draw from them (#2056). Simulation code asks
 * `createSimulationRng` (`simulation-rng.ts`) for a stream instead of seeding one of these itself.
 */
import { rolling31Signed } from '@/kernel/deterministic-hash';

export type RngAlgorithm = 'seeded-lcg' | 'lehmer-minstd' | 'mulberry32';

export interface RngStepResult {
  readonly value: number;
  readonly nextState: number;
}

/** Exact single-step mulberry32 transition matching `createRng` bit-for-bit (#2456). */
export function stepMulberry32(state: number): RngStepResult {
  const nextState = ((state | 0) + 0x6D2B79F5) | 0;
  let t = Math.imul(nextState ^ (nextState >>> 15), 1 | nextState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return {
    value: ((t ^ (t >>> 14)) >>> 0) / 4294967296,
    nextState,
  };
}

/** Exact single-step 32-bit LCG transition matching `seededLcg` bit-for-bit (#2456). */
export function stepSeededLcg(state: number): RngStepResult {
  const nextState = (Math.imul(1664525, state | 0) + 1013904223) | 0;
  return {
    value: (nextState >>> 0) / 0xffffffff,
    nextState,
  };
}

/** Exact single-step Lehmer (48271, mod 2^31-1) transition matching `lehmerRng` bit-for-bit (#2456). */
export function stepLehmerRng(state: number): RngStepResult {
  const nextState = (state * 48271) % 2147483647;
  return {
    value: nextState / 2147483647,
    nextState,
  };
}

/** Pure algorithm-dispatched transition for resumable persisted RNG streams (#2456). */
export function stepRngByAlgorithm(algorithm: RngAlgorithm, state: number): RngStepResult {
  switch (algorithm) {
    case 'seeded-lcg': return stepSeededLcg(state);
    case 'lehmer-minstd': return stepLehmerRng(state);
    case 'mulberry32': return stepMulberry32(state);
  }
}

// Simple seeded PRNG (mulberry32)
export function createRng(seed: string): () => number {
  let h = rolling31Signed(seed);
  return () => {
    const step = stepMulberry32(h);
    h = step.nextState;
    return step.value;
  };
}

// Shared seeded LCG — no Math.random() per project rules.
export function seededLcg(seed: number): () => number {
  let s = seed | 0;
  return () => {
    const step = stepSeededLcg(s);
    s = step.nextState;
    return step.value;
  };
}

/**
 * The Lehmer (48271, mod 2^31-1) stream behind combat, city assaults, beasts and barbarian camps. Its recurrence is
 * not `seededLcg`'s: exchanging the two would change every outcome drawn from it.
 */
export function lehmerRng(seed: number): () => number {
  let s = seed;
  return () => {
    const step = stepLehmerRng(s);
    s = step.nextState;
    return step.value;
  };
}
