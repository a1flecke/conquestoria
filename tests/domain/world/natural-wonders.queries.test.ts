import { describe, expect, it } from 'vitest';
import { getWonderVisionBonus } from '@/domain/world/natural-wonders.queries';

describe('natural wonder effects', () => {
  it('vision bonus returns correct value for wonder tile', () => {
    expect(getWonderVisionBonus('frozen_falls')).toBe(2);
    expect(getWonderVisionBonus('eternal_storm')).toBe(3);
    expect(getWonderVisionBonus('crystal_caverns')).toBe(0);
    expect(getWonderVisionBonus(null)).toBe(0);
  });
});
