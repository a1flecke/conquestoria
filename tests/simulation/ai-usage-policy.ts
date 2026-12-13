import { mkdirSync, writeFileSync } from 'node:fs';
import { emptyUsage, mergeUsage, usageFailures, type Family, type Usage } from './ai-action-usage';

type Matrix = 'short' | 'extended' | 'long';

// The floor is one actual use across a complete deterministic matrix. Pin
// opportunities independently of attempts so removing a caller fails too.
const common: Family[] = [
  'move', 'attack', 'queue', 'complete', 'rush', 'donate', 'rest', 'treaty',
  'tribute', 'war', 'outpost', 'policy', 'mission', 'found', 'worker',
];
const later: Family[] = ['assault', 'pillage', 'upgrade', 'peace'];
const required: Record<Matrix, Family[]> = {
  // The dedicated wounded-army campaign guarantees a Rally opportunity in both playability runs.
  short: [...common, 'rally'],
  extended: [...common, ...later, 'rally'],
  long: [
    ...common, ...later, 'paradrop', 'strike', 'rebase', 'governor', 'relocate',
    'load', 'unload', 'bombard', 'lastStand', 'seize',
  ],
};

// Missing from natural runs, not necessarily unsupported by the AI. #1934
// owns AI decision gaps. #1973 owns missing opportunities in test fixtures.
// The scheduler's forced Seize scenario separately requires a spent grant.
export const AI_DOES_NOT_USE: Partial<Record<Family, `#${number}`>> = {
  airAssault: '#1934',
  reorder: '#1934', reabsorb: '#1934', settlement: '#1934',
  breach: '#1973', recon: '#1934', patrol: '#1934', intercept: '#1934',
  publish: '#1973', route: '#1934', procurement: '#1934',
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
      // A filtered Vitest invocation need not cover the entire matrix.
      return seeds.size === expected ? campaignUsageFailures(matrix, totals) : [];
    },
  };
}
