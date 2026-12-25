/** #2306: the statistics the Micro-Arena reports. Pure functions of game counts. */

export interface Interval {
  readonly low: number;
  readonly high: number;
}

/** 95% Wilson score interval for `successes` out of `trials`; a draw counts as half a success. */
export function wilsonInterval(successes: number, trials: number, z = 1.959964): Interval {
  if (trials === 0) return { low: 0, high: 1 };
  const share = successes / trials;
  const z2 = z * z;
  const centre = (share + z2 / (2 * trials)) / (1 + z2 / trials);
  const half = (z / (1 + z2 / trials)) * Math.sqrt((share * (1 - share)) / trials + z2 / (4 * trials * trials));
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

/** Two-sided exact sign test: how likely a split at least this lopsided is between two equal players. */
export function signTestPValue(wins: number, losses: number): number {
  const games = wins + losses;
  if (games === 0) return 1;
  let term = 0.5 ** games;
  let tail = 0;
  for (let k = 0; k <= Math.min(wins, losses); k++) {
    tail += term;
    term = (term * (games - k)) / (k + 1);
  }
  return Math.min(1, 2 * tail);
}

/** Holm-Bonferroni adjusted p-values, in the order given: compare each with the family-wise error rate wanted. */
export function holmAdjust(pValues: readonly number[]): number[] {
  const ordered = pValues.map((p, index) => ({ p, index })).sort((a, b) => a.p - b.p);
  const adjusted = new Array<number>(pValues.length).fill(1);
  let floor = 0;
  ordered.forEach(({ p, index }, rank) => {
    floor = Math.max(floor, Math.min(1, (pValues.length - rank) * p));
    adjusted[index] = floor;
  });
  return adjusted;
}
