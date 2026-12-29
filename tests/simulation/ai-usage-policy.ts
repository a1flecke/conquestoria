import { mkdirSync, writeFileSync } from 'node:fs';
import { emptyUsage, mergeUsage, usageFailures, type Family, type Usage } from './ai-action-usage';

type Matrix = 'short' | 'extended' | 'long';

// The floor is one actual use across a complete deterministic matrix. Pin
// opportunities independently of attempts so removing a caller fails too.
const common: Family[] = [
  'move', 'attack', 'queue', 'complete', 'rush', 'donate', 'rest', 'treaty',
  'tribute', 'war', 'outpost', 'policy', 'mission', 'found', 'worker', 'intercept',
];
const later: Family[] = ['assault', 'pillage', 'upgrade', 'peace'];
// Dedicated one-round campaigns in the playability runs guarantee these opportunities: a wounded army for Rally, an idle
// caravan for a trade route, and a decisive vassalage war for a settlement (#1934). A long campaign meets the last two
// only by chance, and one unrelated change moved the matrix's single route and single settlement away. The next four
// need a helicopter, a Siegemaster general or a scout aircraft at the front (#2308); the last four, a traced attack, a
// supplier with a surplus, a breakaway city ready to talk and an empty city under attack (#2309).
const seeded: Family[] = ['rally', 'route', 'settlement', 'airAssault', 'breach', 'recon', 'patrol',
  'publish', 'procurement', 'reabsorb', 'reorder'];
const required: Record<Matrix, Family[]> = {
  short: [...common, ...seeded],
  extended: [...common, ...later, ...seeded],
  long: [
    ...common, ...later, 'paradrop', 'strike', 'rebase', 'governor', 'relocate',
    'load', 'unload', 'bombard', 'lastStand', 'seize',
  ],
};

/** Every action family the AI is required to use somewhere in the long matrix: the Scorecard v2 coverage denominator. */
export const AI_ACTION_FAMILIES: readonly Family[] = required.long;

type Exceptions = Partial<Record<Family, `#${number}`>>;

/** Families the AI never uses, each with the issue that owns the gap. Empty since #2309: keep it so. */
const AI_DOES_NOT_USE: Exceptions = {};

/**
 * Actions the long campaigns need not contain yet: the AI builds no fighters in them (#2596). The short matrix still
 * requires each one, and it stays in the coverage score above. Delete the entry with that fix.
 */
const LONG_FLOOR_WAITS_FOR: Exceptions = { intercept: '#2596' };

export function campaignUsageFailures(matrix: Matrix, totals: Usage, exceptions: Exceptions = AI_DOES_NOT_USE) {
  const errors = usageFailures(
    totals, required[matrix].filter(family => matrix !== 'long' || !LONG_FLOOR_WAITS_FOR[family]),
  );
  for (const family of Object.keys(totals) as Family[]) {
    const owner = exceptions[family];
    if (owner && totals[family].successes) errors.push(family + ': remove stale exception ' + owner);
    if (!owner && !Object.values(required).some(list => list.includes(family))) {
      errors.push(family + ': missing usage floor or owner');
    }
  }
  return errors;
}

export function campaignUsage(matrix: Matrix) {
  const totals = emptyUsage();
  const seeds = new Set<string>();
  return {
    record(seed: string, usage: Usage) {
      const directory = '.verification/ai-action-usage/' + matrix;
      mkdirSync(directory, { recursive: true });
      writeFileSync(directory + '/' + encodeURIComponent(seed) + '.json', JSON.stringify(usage, null, 2) + '\n');
      if (seeds.has(seed)) throw new Error('Duplicate AI campaign seed ' + seed);
      seeds.add(seed);
      mergeUsage(totals, usage);
    },
    failures(expected: number) {
      // More seeds than expected means the count drifted and the floor would never be checked (#2305).
      if (seeds.size > expected) return [`usage matrix recorded ${seeds.size} seeds, expected ${expected}`];
      // A filtered Vitest invocation need not cover the entire matrix.
      return seeds.size === expected ? campaignUsageFailures(matrix, totals) : [];
    },
  };
}
