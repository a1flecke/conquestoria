import { describe, expect, it } from 'vitest';
import { lehmerRng } from '@/kernel/deterministic-rng';

describe('lehmerRng', () => {
  it('chains the 48271 Lehmer recurrence from the raw seed', () => {
    const rng = lehmerRng(1);
    expect([rng(), rng()].map(value => Math.round(value * 2147483647))).toEqual([48271, 182605794]);
  });
});
