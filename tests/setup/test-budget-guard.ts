import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { afterAll } from 'vitest';
import type { RunnerTask, RunnerTestFile } from 'vitest';
import { findTestBudgetViolations, testBudgetKey, type CollectedTest, type TestBudgetLedger } from '../../scripts/test-budget.mjs';

/**
 * Registered for every test file by `vite.config.ts` (`setupFiles`). After a file's tests, it compares each test the
 * profile measured as heavy against the timeout Vitest actually gives it, and fails the file if one is too small or
 * no longer exists. See `scripts/test-budget.mjs` for the contract.
 */

const REPO_ROOT = resolve(__dirname, '../..');
const ledger = JSON.parse(readFileSync(resolve(REPO_ROOT, 'scripts/data/test-budget-ledger.json'), 'utf8')) as TestBudgetLedger;

function collect(task: RunnerTask, names: readonly string[], out: CollectedTest[]): void {
  if (task.type === 'test') {
    out.push({ key: testBudgetKey([...names, task.name]), timeout: task.timeout });
    return;
  }
  for (const child of task.tasks) collect(child, [...names, task.name], out);
}

// While `yarn test:profile:default` measures (CI_SHARD_PROFILE=1) the ledger is about to be replaced, so the guard
// stands aside; `collect-test-budget-ledger.mjs` reports the same violations from that run's declared timeouts.
const PROFILING = process.env.CI_SHARD_PROFILE === '1';

afterAll(({}, suite) => {
  if (PROFILING) return;
  // A setup file's hooks belong to the file itself, so this is the whole collected file.
  const file = suite as RunnerTestFile;
  const path = relative(REPO_ROOT, file.filepath);
  const collected: CollectedTest[] = [];
  for (const task of file.tasks) collect(task, [], collected);
  const violations = findTestBudgetViolations(path, collected, ledger.tests[path]);
  if (violations.length > 0) {
    throw new Error(`Test budget guard (scripts/test-budget.mjs):\n${violations.join('\n')}`);
  }
});
