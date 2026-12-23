import { describe, expect, it } from 'vitest';
import { createRng } from '@/systems/deterministic-rng';
import { fixtureValue } from '../helpers/fixture-value';
import {
  scoreAIQuality,
  SCORECARD_CATEGORY_IDS,
  type AIQualityScorecard,
  type ScorecardCategoryId,
} from './ai-quality-scorecard';
import { comparePairedScorecards, formatPairedComparison, type PairedMeasure, type ScorecardPair } from './paired-seeds';

type Counts = Partial<Record<ScorecardCategoryId, [mistakes: number, opportunities: number]>>;

function card(counts: Counts, outcomes: Partial<AIQualityScorecard['outcomes']> = {}): AIQualityScorecard {
  const empty = scoreAIQuality([]);
  for (const id of SCORECARD_CATEGORY_IDS) {
    const [mistakes, opportunities] = counts[id] ?? [0, 100];
    empty.categories[id] = { mistakes, opportunities, ratePer100: opportunities === 0 ? 0 : (100 * mistakes) / opportunities };
  }
  return { ...empty, outcomes: { ...empty.outcomes, ...outcomes } };
}

function pairs(count: number, make: (i: number) => [baseline: AIQualityScorecard, current: AIQualityScorecard]): ScorecardPair[] {
  return Array.from({ length: count }, (_, i) => {
    const [baseline, current] = make(i);
    return { scenario: 's', variant: `alt${i + 1}`, baseline, current };
  });
}

function measure(input: readonly ScorecardPair[], id: string): PairedMeasure {
  return fixtureValue(comparePairedScorecards(input).measures.find(m => m.id === id));
}

describe('paired-seed comparison (#1934)', () => {
  it('calls a consistent improvement real, though every other measure was checked too', () => {
    const result = measure(pairs(12, i => [
      card({ 'unit-excess': [30 + i, 100] }), card({ 'unit-excess': [10 + i, 100] }),
    ]), 'unit-excess');

    expect(result).toMatchObject({ fell: 12, same: 0, rose: 0, change: -20, verdict: 'real' });
    // Only "swap nothing" and "swap everything" are this extreme, of 4096.
    expect(result.luckChance).toBeCloseTo(2 / 4096, 3);
  });

  it('puts one runaway game down to luck, however large it is', () => {
    const result = measure(pairs(12, i => [
      card({ 'idle-settler': [5, 100] }), card({ 'idle-settler': [i === 0 ? 100 : 5, 100] }),
    ]), 'idle-settler');

    expect(result.change).toBeGreaterThan(7);
    expect(result).toMatchObject({ rose: 1, same: 11, verdict: 'luck', luckChance: 1 });
  });

  it('calls a change that passes only on its own a hint, not a conclusion', () => {
    // Seven games better by the same amount: 2 of 128 swaps are as extreme (0.016). With a second measure tested, the
    // adjusted chance is 0.031; with the index and three noisy categories beside it, it no longer passes.
    const noisy = createRng('noise');
    const noise = (): [number, number] => [Math.floor(noisy() * 50), 100];
    const result = measure(pairs(7, () => [
      card({ 'unit-excess': [30, 100], 'idle-city': noise(), 'gold-hoard': noise(), 'research-stall': noise() }),
      card({ 'unit-excess': [20, 100], 'idle-city': noise(), 'gold-hoard': noise(), 'research-stall': noise() }),
    ]), 'unit-excess');

    expect(result.luckChance).toBeLessThanOrEqual(0.05);
    expect(result.adjustedLuckChance).toBeGreaterThan(0.05);
    expect(result.verdict).toBe('hint');
  });

  it('cannot call anything real from too few seeds, and says so', () => {
    const comparison = comparePairedScorecards(pairs(3, () => [
      card({ 'unit-excess': [90, 100] }), card({ 'unit-excess': [0, 100] }),
    ]));

    expect(comparison.smallestPossibleLuckChance).toBe(0.25);
    expect(comparison.measures.map(m => m.verdict)).not.toContain('real');
  });

  it('reports identical games as unchanged', () => {
    const comparison = comparePairedScorecards(pairs(5, i => [
      card({ 'unit-excess': [i, 100] }), card({ 'unit-excess': [i, 100] }),
    ]));

    expect(new Set(comparison.measures.map(m => m.verdict))).toEqual(new Set(['same']));
  });

  it('gives a seed whose rate did not change no weight, even when its number of chances did', () => {
    // Three seeds changed, so nothing can be less likely than 2 of 8. Comparing pooled rates let the other twelve
    // seeds' differing chances break the ties, and called this 0.009 on a real 15-seed run.
    const result = measure(pairs(12, i => [
      card({ 'plan-stuck': [0, 100 + 7 * i] }), card({ 'plan-stuck': [i < 3 ? 10 + i : 0, 150 - 5 * i] }),
    ]), 'plan-stuck');

    expect(result).toMatchObject({ rose: 3, same: 9, luckChance: 0.25, verdict: 'luck' });
  });

  it('ignores a seed in which only one revision had any chance to err', () => {
    const result = measure(pairs(4, () => [
      card({ 'weak-civ-ignored': [0, 0] }), card({ 'weak-civ-ignored': [40, 40] }),
    ]), 'weak-civ-ignored');

    expect(result).toMatchObject({ change: 0, same: 4, verdict: 'same' });
  });

  it('pools by opportunities, as the matrix roll-up does', () => {
    const result = measure(pairs(2, i => [
      card({ 'unit-excess': i === 0 ? [10, 10] : [0, 990] }), card({ 'unit-excess': [0, 100] }),
    ]), 'unit-excess');

    expect(result.baseline).toBe(1);
  });

  it('rarely calls luck real: at most about 1 comparison in 20 when nothing changed', () => {
    const random = createRng('null-comparisons');
    const noise = (): [number, number] => [Math.floor(random() ** 4 * 100), 100];
    let falseAlarms = 0;
    const comparisons = 200;
    for (let n = 0; n < comparisons; n++) {
      const cards = (): AIQualityScorecard => card({ 'idle-settler': noise(), 'unit-excess': noise(), 'gold-hoard': noise() });
      const result = comparePairedScorecards(pairs(8, () => [cards(), cards()]));
      if (result.measures.some(m => m.verdict === 'real')) falseAlarms += 1;
    }

    // Expected at most 10 of 200; 20 is over three standard deviations above that.
    expect(falseAlarms).toBeLessThanOrEqual(20);
  });

  it('gives the same answer every time once it samples the swaps', () => {
    const random = createRng('sampled');
    const input = pairs(15, () => [
      card({ 'unit-excess': [Math.floor(random() * 50), 100] }), card({ 'unit-excess': [Math.floor(random() * 30), 100] }),
    ]);

    expect(comparePairedScorecards(input)).toEqual(comparePairedScorecards(input));
  });

  it('says which way a real change went, and takes no side on captures', () => {
    const table = formatPairedComparison(comparePairedScorecards(pairs(12, i => [
      card({ 'unit-excess': [40 + i, 100] }, { meanAiCitiesAtEnd: 5, aiCapturesMade: 1 }),
      card({ 'unit-excess': [10 + i, 100] }, { meanAiCitiesAtEnd: 3, aiCapturesMade: 4 }),
    ])));

    expect(table).toMatch(/\| unit-excess .*REAL better \|/);
    expect(table).toMatch(/\| meanAiCitiesAtEnd .*REAL WORSE \|/);
    expect(table).toMatch(/\| aiCapturesMade .*REAL \|/);
  });

  it('refuses an empty comparison', () => {
    expect(() => comparePairedScorecards([])).toThrow('no pairs');
  });
});
