import type { Unit } from '@/domain/units';

export const OVEREXTENDED_COMBAT_MULTIPLIER = 0.9; // contract §29: -10%, data-driven

export interface LandSupplyCombatPenalty {
  multiplier: number;
  label?: string;
}

/** Mirrors resolveFortificationDefense's { multiplier, label? } shape (fortification-system.ts) so combat-context.ts wires both identically. */
export function resolveLandSupplyCombatPenalty(unit: Pick<Unit, 'landSupply'>): LandSupplyCombatPenalty {
  const state = unit.landSupply?.state;
  if (state !== 'degraded' && state !== 'severe') return { multiplier: 1 };
  return { multiplier: OVEREXTENDED_COMBAT_MULTIPLIER, label: `Overextended -${Math.round((1 - OVEREXTENDED_COMBAT_MULTIPLIER) * 100)}%` };
}
