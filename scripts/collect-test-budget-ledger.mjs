#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildTestBudgetLedger, findProfileBudgetViolations } from './test-budget.mjs';

/**
 * Writes `scripts/data/test-budget-ledger.json` from a `yarn test:profile:default` run, stamped with the commit the
 * shard allocation in the same `yarn test:ci-shards:allocate` command uses. Exits non-zero, after writing, when a
 * listed test's declared budget is already too small, naming each one (contract: `scripts/test-budget.mjs`).
 */

function argument(flag) {
  const index = process.argv.indexOf(flag);
  return index < 0 ? undefined : process.argv[index + 1];
}

const input = argument('--input');
const output = argument('--output');
if (!input || !output) {
  console.error('usage: collect-test-budget-ledger.mjs --input <test-budgets.json> --output <ledger.json> [--source-commit <sha>]');
  process.exit(2);
}

try {
  const profile = JSON.parse(readFileSync(input, 'utf8'));
  if (profile?.schemaVersion !== 1 || !Array.isArray(profile.tests) || profile.tests.length === 0) {
    throw new Error('profile must contain schemaVersion 1 and a non-empty tests array');
  }
  const commit = argument('--source-commit') ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (!/^[0-9a-f]{40}$/i.test(commit)) throw new Error('--source-commit must be a full Git SHA');
  const ledger = buildTestBudgetLedger(profile.tests, { commit, timingSource: 'vitest-test-budget-reporter' });
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(ledger, null, 2)}\n`);
  const violations = findProfileBudgetViolations(profile.tests, ledger);
  if (violations.length > 0) {
    console.error(`collect-test-budget-ledger: wrote ${output}; ${violations.length} test(s) need a larger budget:\n${violations.join('\n')}`);
    process.exit(1);
  }
} catch (error) {
  console.error(`collect-test-budget-ledger failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
