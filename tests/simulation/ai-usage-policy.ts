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
// only by chance, and one unrelated change moved the matrix's single route and single settlement away. The other four
// need a helicopter, a Siegemaster general or a scout aircraft at the front (#2308).
const seeded: Family[] = ['rally', 'route', 'settlement', 'airAssault', 'breach', 'recon', 'patrol'];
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

// Missing from natural runs, not necessarily unsupported by the AI. #1934
// owns AI decision gaps. #1973 owns missing opportunities in test fixtures.
// The scheduler's forced Seize scenario separately requires a spent grant.
const AI_DOES_NOT_USE: Partial<Record<Family, `#${number}`>> = {
  reorder: '#1934', reabsorb: '#1934',
  publish: '#1973', procurement: '#1934',
};

export function campaignUsageFailures(matrix: Matrix, totals: Usage) {
  const errors = usageFailures(totals, required[matrix]);
  for (const family of Object.keys(totals) as Family[]) {
    const owner = AI_DOES_NOT_USE[family];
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
