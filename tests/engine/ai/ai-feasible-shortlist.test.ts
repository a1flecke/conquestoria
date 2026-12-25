import { describe, expect, it } from 'vitest';
import { takeFeasible } from '@/engine/ai/ai-feasible-shortlist';

describe('takeFeasible (#1922)', () => {
  const ranked = [1, 2, 3, 4, 5, 6, 7, 8];
  const even = (value: number) => value % 2 === 0;

  it('keeps the first feasible items in rank order, past infeasible ones ranked above them', () => {
    expect(takeFeasible(ranked, { want: 3, maxChecks: 99, isFeasible: even })).toEqual([2, 4, 6]);
  });

  it('stops testing once it has enough', () => {
    const tested: number[] = [];
    takeFeasible(ranked, { want: 2, maxChecks: 99, isFeasible: value => { tested.push(value); return even(value); } });
    expect(tested).toEqual([1, 2, 3, 4]);
  });

  it('spends at most maxChecks tests, returning what they found', () => {
    const tested: number[] = [];
    const taken = takeFeasible(ranked, {
      want: 3, maxChecks: 3, isFeasible: value => { tested.push(value); return even(value); },
    });
    expect(tested).toEqual([1, 2, 3]);
    expect(taken).toEqual([2]);
  });

  it('returns nothing for want 0 and tests nothing', () => {
    let tests = 0;
    expect(takeFeasible(ranked, { want: 0, maxChecks: 99, isFeasible: () => { tests += 1; return true; } })).toEqual([]);
    expect(tests).toBe(0);
  });
});
