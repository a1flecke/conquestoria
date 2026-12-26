
import { clamp } from '@/kernel/compare';/** #2342: how much one exchange hurts. Shared by unit combat and by a city's return damage. */

/** A hit between equals before the era scale: 20 to 30, average 25. */
export const COMBAT_BASE_DAMAGE_MIN = 20;
export const COMBAT_BASE_DAMAGE_SPREAD = 10;
/** Past this strength advantage, more strength adds no damage. */
export const COMBAT_MAX_STRENGTH_RATIO = 8;
export const COMBAT_MAX_HIT = 100;

export interface RatioDamageInput {
  atkStrength: number;
  defStrength: number;
  /** Uniform [0,1): the swing, 0.8 to 1.25 and even in both directions. */
  ratioRoll: number;
  /** Uniform [0,1): the base damage. */
  baseRoll: number;
  eraScale: number;
}

/** Unrounded, uncapped damage: callers apply their own multipliers, then `limitHit`. */
export function computeRatioDamage(input: RatioDamageInput): { dealt: number; taken: number } {
  const { atkStrength, defStrength } = input;
  const rawRatio = defStrength > 0 ? atkStrength / defStrength : COMBAT_MAX_STRENGTH_RATIO;
  const ratio = clamp(rawRatio, 1 / COMBAT_MAX_STRENGTH_RATIO, COMBAT_MAX_STRENGTH_RATIO);
  const swing = 0.8 * Math.pow(1.5625, input.ratioRoll);
  const base = (COMBAT_BASE_DAMAGE_MIN + input.baseRoll * COMBAT_BASE_DAMAGE_SPREAD) * input.eraScale;
  return { dealt: base * ratio * swing, taken: base / (ratio * swing) };
}

export function limitHit(damage: number, cap: number = COMBAT_MAX_HIT): number {
  return Math.min(cap, Math.round(damage));
}
