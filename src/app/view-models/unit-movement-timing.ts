/**
 * How long a unit's move takes on screen. The renderer animates over it and the movement sound effects
 * are spaced across it, so both read the same numbers.
 */
export const MOVEMENT_MS_PER_HEX = 220;
export const MOVEMENT_MAX_MS = 800;

export function getMovementDurationMs(stepCount: number): number {
  return Math.min(MOVEMENT_MAX_MS, stepCount * MOVEMENT_MS_PER_HEX);
}
