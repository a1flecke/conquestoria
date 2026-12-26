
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
  const atkStrength = Number.isFinite(input.atkStrength) ? Math.max(0, input.atkStrength) : 0;
  const defStrength = Number.isFinite(input.defStrength) ? Math.max(0, input.defStrength) : 0;
  const ratioRoll = Number.isFinite(input.ratioRoll) ? clamp(input.ratioRoll, 0, 1) : 0.5;
  const baseRoll = Number.isFinite(input.baseRoll) ? clamp(input.baseRoll, 0, 1) : 0.5;
  const eraScale = Number.isFinite(input.eraScale) ? Math.max(0, input.eraScale) : 1;
  const rawRatio = defStrength > 0 ? atkStrength / defStrength : COMBAT_MAX_STRENGTH_RATIO;
  const ratio = clamp(rawRatio, 1 / COMBAT_MAX_STRENGTH_RATIO, COMBAT_MAX_STRENGTH_RATIO);
  const swing = 0.8 * Math.pow(1.5625, ratioRoll);
  const base = (COMBAT_BASE_DAMAGE_MIN + baseRoll * COMBAT_BASE_DAMAGE_SPREAD) * eraScale;
  return { dealt: base * ratio * swing, taken: base / (ratio * swing) };
}

export function limitHit(damage: number, cap: number = COMBAT_MAX_HIT): number {
  if (!Number.isFinite(damage)) return 0;
  const safeCap = Number.isFinite(cap) ? Math.max(0, cap) : COMBAT_MAX_HIT;
  return Math.min(safeCap, Math.max(0, Math.round(damage)));
}
