/** Orderings, equality and bounds with no game knowledge. */
import type { HexCoord } from '@/kernel/hex';

/** Code-unit order, so a sort is the same in every locale. */
export function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sameCoord(left: HexCoord, right: HexCoord): boolean {
  return left.q === right.q && left.r === right.r;
}

/** `value` held within the bounds. When the bounds cross, the minimum wins. */
export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

/** `value` held within the bounds; anything that is not a finite number reads as the minimum. */
export function clampFinite(value: number, minimum: number, maximum: number): number {
  return Number.isFinite(value) ? clamp(value, minimum, maximum) : minimum;
}
