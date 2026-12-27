import { describe, expect, it } from 'vitest';
import { getMovementDurationMs, MOVEMENT_MAX_MS, MOVEMENT_MS_PER_HEX } from '@/application/view-models/unit-movement-timing';

describe('getMovementDurationMs', () => {
  it('uses 220 ms per step for a single-hex move', () => {
    expect(getMovementDurationMs(1)).toBe(MOVEMENT_MS_PER_HEX);
  });

  it('scales linearly up to the cap', () => {
    expect(getMovementDurationMs(2)).toBe(MOVEMENT_MS_PER_HEX * 2);
    expect(getMovementDurationMs(3)).toBe(MOVEMENT_MS_PER_HEX * 3);
  });

  it('caps at MOVEMENT_MAX_MS for long paths', () => {
    expect(getMovementDurationMs(100)).toBe(MOVEMENT_MAX_MS);
  });

  it('exports named constants so callers can reason about timing', () => {
    expect(MOVEMENT_MS_PER_HEX).toBe(220);
    expect(MOVEMENT_MAX_MS).toBe(800);
  });
});
