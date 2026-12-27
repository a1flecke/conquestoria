import { describe, it, expect } from 'vitest';
import { resolveWorldPressureFlags } from '@/domain/civs/world-pressure-flags.queries';
import type { GameSettings } from '@/core/types';

describe('resolveWorldPressureFlags', () => {
  it('defaults aiPressure to "full" (#529 MR3), aiPressureVisibility to true (#531 MR5), and aiCrisisInteractions to "full" (#533 MR7), for legacy saves (undefined settings fields)', () => {
    expect(resolveWorldPressureFlags({} as GameSettings)).toEqual({
      aiPressure: 'full', aiPressureVisibility: true, aiCrisisInteractions: 'full',
    });
    expect(resolveWorldPressureFlags(undefined)).toEqual({
      aiPressure: 'full', aiPressureVisibility: true, aiCrisisInteractions: 'full',
    });
  });
  it('defaults aiPressureVisibility to false only when explicitly set that way', () => {
    expect(resolveWorldPressureFlags({ aiPressureVisibility: false } as GameSettings).aiPressureVisibility).toBe(false);
  });
  it('defaults aiCrisisInteractions to "off" only when explicitly set that way', () => {
    expect(resolveWorldPressureFlags({ aiCrisisInteractions: 'off' } as GameSettings).aiCrisisInteractions).toBe('off');
  });
  it('defaults aiPressure to "off" only when explicitly set that way', () => {
    expect(resolveWorldPressureFlags({ aiPressure: 'off' } as GameSettings).aiPressure).toBe('off');
  });
  it('passes explicit values through', () => {
    const settings = { aiPressure: 'pirates', aiPressureVisibility: true, aiCrisisInteractions: 'benign' } as GameSettings;
    expect(resolveWorldPressureFlags(settings)).toEqual({
      aiPressure: 'pirates', aiPressureVisibility: true, aiCrisisInteractions: 'benign',
    });
  });
});
