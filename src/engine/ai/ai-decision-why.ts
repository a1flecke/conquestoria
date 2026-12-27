/**
 * #2310: why the AI chose what it did, in words a person can read and numbers a test can check. A score is made of
 * named terms, and the reason given is the largest of the very terms that were added up, so it cannot say anything
 * else than what decided. A leaf: every ranker may import it.
 */

/** What a score is made of: each part by what it stands for. */
export type AITerms = Readonly<Record<string, number>>;

/** What `gain` counts: production turns, a ranker's own points, points of relations, or strength as a multiple of theirs. */
export type AIWhyUnit = 'PTE' | 'points' | 'relations' | 'strength';

export interface AIDecisionDriver {
  readonly what: string;
  readonly worth: number;
}

export interface AIDecisionWhy {
  /** How much better the choice is than leaving it, in `unit`. */
  readonly gain: number;
  readonly unit: AIWhyUnit;
  /** The one or two largest reasons, for or against, largest first. */
  readonly drivers: readonly AIDecisionDriver[];
  /** The same in one line: `+3.2 PTE: the exchange of blows +4.1, danger afterwards -0.9`. */
  readonly text: string;
}

export function sumOf(terms: AITerms): number {
  let sum = 0;
  for (const what in terms) sum += terms[what] ?? 0;
  return sum;
}

/** `terms`, or nothing at all where they add up to a loss: a last resort is worthless, not worse than that. */
export const neverALoss = (terms: AITerms): AITerms => (sumOf(terms) < 0 ? { 'a last resort': 0 } : terms);

/** The parts of a move that has two sides: what is there, less what staying would have been worth. */
export function gainOver(terms: AITerms, otherwise: AITerms): AITerms {
  const gained: Record<string, number> = { ...terms };
  for (const what in otherwise) gained[what] = (gained[what] ?? 0) - (otherwise[what] ?? 0);
  return gained;
}

const signed = (value: number): string => {
  const shown = value.toFixed(Math.abs(value) < 10 ? 1 : 0);
  return value < 0 || shown.startsWith('-') ? shown : `+${shown}`;
};

export function explain(gain: number, unit: AIWhyUnit, terms: AITerms): AIDecisionWhy {
  const byWeight = Object.entries(terms)
    .map(([what, worth]) => ({ what, worth }))
    .sort((left, right) => Math.abs(right.worth) - Math.abs(left.worth) || left.what.localeCompare(right.what));
  const [first = { what: 'nothing better to do', worth: 0 }, second] = byWeight;
  const drivers = second && second.worth !== 0 ? [first, second] : [first];
  return {
    gain, unit, drivers,
    text: `${signed(gain)} ${unit}: ${drivers.map(({ what, worth }) => `${what} ${signed(worth)}`).join(', ')}`,
  };
}

/** The reason for something that is worth the sum of its terms. */
export const because = (terms: AITerms, unit: AIWhyUnit = 'PTE'): AIDecisionWhy => explain(sumOf(terms), unit, terms);
