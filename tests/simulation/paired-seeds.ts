/**
 * Paired-seed comparison of two AI revisions (#1934).
 *
 * One seed per campaign cannot tell an AI change from luck: on one unchanged revision, choosing a different seed for
 * each of five campaigns moved the pooled `mistakeIndex` between 31 and 126. So both revisions play the same seeds and
 * this module asks, for each measure, how often luck alone would give a difference this large.
 *
 * The test is a sign-flip (paired permutation) test. If the change did nothing, then within a pair it is a coin toss
 * which card came from which revision, so swapping the two cards of a pair gives an equally likely result. The share of
 * all such swaps that differ by at least as much as the real one is `luckChance`. It assumes no distribution, which
 * matters here: one stuck settler can carry most of a category's count.
 *
 * What is swapped is each seed's own change of rate, weighted by the chances both revisions had (Mantel-Haenszel
 * weights). A seed whose rate did not change therefore counts for nothing. Pooling all mistakes and chances first, as
 * the matrix roll-up does, let unchanged seeds with differing numbers of chances make a three-seed change look certain.
 *
 * Many measures are read at once and one of them will look special by luck, so `real` needs the Holm-adjusted chance to
 * pass, and a measure that passes only on its own is a `hint`: worth more seeds, not a conclusion.
 *
 * Pure analysis of saved scorecards, and a diagnostic: never a merge gate or a ratchet input.
 */
import { createRng } from '@/systems/deterministic-rng';
import { SCORECARD_CATEGORY_IDS, type AIQualityScorecard, type ScorecardCategoryId } from './ai-quality-scorecard';

export interface ScorecardPair {
  scenario: string;
  variant: string;
  baseline: AIQualityScorecard;
  current: AIQualityScorecard;
}

/**
 * `real`: luck is an unlikely explanation even though many measures were checked. `hint`: unlikely for this measure
 * alone. `luck`: luck explains it well. `same`: no pair differs at all.
 */
export type PairedVerdict = 'real' | 'hint' | 'luck' | 'same';

export interface PairedMeasure {
  id: string;
  /** Which way is good. Captures are neither: more war is not better play by itself. */
  better: 'lower' | 'higher' | 'neither';
  /** The measure pooled over every game, as `summarizeScorecards` pools it: for reading, not for the test. */
  baseline: number;
  current: number;
  /** The change within seeds, which is what is tested; it can differ from `current - baseline` a little. */
  change: number;
  /** Pairs whose own value fell, stayed and rose. */
  fell: number;
  same: number;
  rose: number;
  /** 19 times in 20, luck alone moves this measure by no more than this. */
  luckBand: number;
  /** Chance that luck alone gives a change at least this large, for this measure read on its own. */
  luckChance: number;
  /** The same after allowing for every measure that was checked (Holm). */
  adjustedLuckChance: number;
  verdict: PairedVerdict;
}

export interface PairedComparison {
  pairs: number;
  /** The smallest `luckChance` this many differing pairs can reach; above 0.05 no measure can be called real. */
  smallestPossibleLuckChance: number;
  measures: PairedMeasure[];
}

interface MeasureDefinition {
  id: string;
  better: PairedMeasure['better'];
  pooled: (cards: readonly AIQualityScorecard[]) => number;
  /** What each pair adds to the change; swapping a pair's cards flips the sign of its entry. */
  changes: (pairs: readonly ScorecardPair[]) => number[];
}

const SIGNIFICANCE = 0.05;
/** Up to this many pairs every swap is tried (4096); beyond it, a fixed seeded sample is. */
const EXHAUSTIVE_PAIRS = 12;
const SAMPLED_SWAPS = 10_000;
const EPSILON = 1e-9;

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function pooledRate(cards: readonly AIQualityScorecard[], id: ScorecardCategoryId): number {
  const opportunities = sum(cards.map(card => card.categories[id].opportunities));
  return opportunities === 0 ? 0 : (100 * sum(cards.map(card => card.categories[id].mistakes))) / opportunities;
}

function rateChanges(pairs: readonly ScorecardPair[], id: ScorecardCategoryId): number[] {
  const weighted = pairs.map(pair => {
    const before = pair.baseline.categories[id];
    const after = pair.current.categories[id];
    // Zero when either revision had no chance to err: there is no pair of rates to compare.
    const weight = before.opportunities * after.opportunities === 0
      ? 0
      : (before.opportunities * after.opportunities) / (before.opportunities + after.opportunities);
    const change = weight === 0
      ? 0
      : 100 * (after.mistakes / after.opportunities - before.mistakes / before.opportunities);
    return { weight, change };
  });
  const totalWeight = sum(weighted.map(entry => entry.weight));
  return weighted.map(entry => (totalWeight === 0 ? 0 : (entry.weight * entry.change) / totalWeight));
}

function outcomeMeasure(id: keyof AIQualityScorecard['outcomes'], better: PairedMeasure['better']): MeasureDefinition {
  return {
    id,
    better,
    pooled: cards => sum(cards.map(card => card.outcomes[id])) / cards.length,
    changes: pairs => pairs.map(pair => (pair.current.outcomes[id] - pair.baseline.outcomes[id]) / pairs.length),
  };
}

const MEASURES: readonly MeasureDefinition[] = [
  {
    id: 'mistakeIndex',
    better: 'lower',
    pooled: cards => sum(SCORECARD_CATEGORY_IDS.map(id => pooledRate(cards, id))),
    changes: pairs => {
      const byCategory = SCORECARD_CATEGORY_IDS.map(id => rateChanges(pairs, id));
      return pairs.map((_, i) => sum(byCategory.map(changes => changes[i] ?? 0)));
    },
  },
  ...SCORECARD_CATEGORY_IDS.map((id): MeasureDefinition => ({
    id, better: 'lower', pooled: cards => pooledRate(cards, id), changes: pairs => rateChanges(pairs, id),
  })),
  outcomeMeasure('meanAiCitiesAtEnd', 'higher'),
  outcomeMeasure('meanAiCompletedTechsAtEnd', 'higher'),
  outcomeMeasure('aiCapturesMade', 'neither'),
];

/** Every way to swap the pairs, or a seeded sample. The first entry is always "swap nothing": the real result. */
function swapPatterns(pairCount: number): boolean[][] {
  if (pairCount <= EXHAUSTIVE_PAIRS) {
    return Array.from({ length: 2 ** pairCount }, (_, mask) =>
      Array.from({ length: pairCount }, (_unused, bit) => (mask & (1 << bit)) !== 0));
  }
  const random = createRng('paired-seeds-swaps');
  return [
    Array.from({ length: pairCount }, () => false),
    ...Array.from({ length: SAMPLED_SWAPS }, () => Array.from({ length: pairCount }, () => random() < 0.5)),
  ];
}

function round(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function measurePairs(
  definition: MeasureDefinition,
  pairs: readonly ScorecardPair[],
  patterns: readonly boolean[][],
): Omit<PairedMeasure, 'adjustedLuckChance' | 'verdict'> {
  const changes = definition.changes(pairs);
  const change = sum(changes);
  const byLuck = patterns
    .map(pattern => Math.abs(sum(changes.map((value, i) => (pattern[i] ? -value : value)))))
    .sort((a, b) => a - b);
  return {
    id: definition.id,
    better: definition.better,
    baseline: round(definition.pooled(pairs.map(pair => pair.baseline)), 3),
    current: round(definition.pooled(pairs.map(pair => pair.current)), 3),
    change: round(change, 3),
    fell: changes.filter(d => d < -EPSILON).length,
    same: changes.filter(d => Math.abs(d) <= EPSILON).length,
    rose: changes.filter(d => d > EPSILON).length,
    luckBand: round(byLuck[Math.ceil(0.95 * byLuck.length) - 1] ?? 0, 3),
    luckChance: byLuck.filter(d => d >= Math.abs(change) - EPSILON).length / Math.max(1, byLuck.length),
  };
}

export function comparePairedScorecards(pairs: readonly ScorecardPair[]): PairedComparison {
  if (pairs.length === 0) throw new Error('comparePairedScorecards: no pairs to compare');
  const patterns = swapPatterns(pairs.length);
  const raw = MEASURES.map(definition => measurePairs(definition, pairs, patterns));

  // Holm: the smallest chance is multiplied by the number of measures tested, the next by one fewer, and so on, never
  // letting a larger chance end up below a smaller one. A measure no pair changed was not a test.
  const tested = raw.filter(measure => measure.same < pairs.length).sort((a, b) => a.luckChance - b.luckChance);
  const adjusted = new Map<string, number>();
  let floor = 0;
  tested.forEach((measure, rank) => {
    floor = Math.max(floor, Math.min(1, measure.luckChance * (tested.length - rank)));
    adjusted.set(measure.id, floor);
  });

  return {
    pairs: pairs.length,
    smallestPossibleLuckChance: round(Math.max(2 / 2 ** pairs.length, 1 / patterns.length), 5),
    measures: raw.map(measure => {
      const adjustedLuckChance = adjusted.get(measure.id) ?? 1;
      let verdict: PairedVerdict = 'luck';
      if (measure.same === pairs.length) verdict = 'same';
      else if (adjustedLuckChance <= SIGNIFICANCE) verdict = 'real';
      else if (measure.luckChance <= SIGNIFICANCE) verdict = 'hint';
      return {
        ...measure,
        luckChance: round(measure.luckChance, 4),
        adjustedLuckChance: round(adjustedLuckChance, 4),
        verdict,
      };
    }),
  };
}

const VERDICT_TEXT: Record<PairedVerdict, string> = {
  real: 'REAL',
  hint: 'hint, needs more seeds',
  luck: 'could be luck',
  same: 'unchanged',
};

function describeVerdict(measure: PairedMeasure): string {
  if (measure.verdict !== 'real' || measure.better === 'neither') return VERDICT_TEXT[measure.verdict];
  return `${VERDICT_TEXT.real} ${(measure.change < 0) === (measure.better === 'lower') ? 'better' : 'WORSE'}`;
}

/** A Markdown table, ready for a PR body. */
export function formatPairedComparison(comparison: PairedComparison): string {
  const rows = comparison.measures.map(m =>
    `| ${m.id} | ${m.baseline.toFixed(1)} | ${m.current.toFixed(1)} | ${m.change > 0 ? '+' : ''}${m.change.toFixed(1)} | ±${m.luckBand.toFixed(1)} `
    + `| ${m.fell} / ${m.same} / ${m.rose} | ${m.luckChance.toFixed(3)} | ${describeVerdict(m)} |`);
  return [
    `${comparison.pairs} seeds, each played by both revisions.`,
    '',
    '| Measure | Baseline | Current | Change | Luck alone | Seeds fell / same / rose | Chance of luck | Verdict |',
    '|---|---:|---:|---:|---:|---|---:|---|',
    ...rows,
  ].join('\n');
}
