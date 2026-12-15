import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, relative, sep } from 'node:path';

/**
 * Vitest reporter for `yarn test:profile:default`: records every test's duration and the timeout Vitest gave it, for
 * `scripts/collect-test-budget-ledger.mjs` (contract: `scripts/test-budget.mjs`).
 */
export const TEST_BUDGET_PROFILE_PATH = '.verification/ci-shard-profile/test-budgets.json';

function names(task) {
  const chain = [];
  for (let current = task; current && current.type !== undefined && !('filepath' in current); current = current.suite) {
    chain.unshift(current.name);
  }
  return chain;
}

export default class TestBudgetReporter {
  rows = [];

  onTestCaseResult(testCase) {
    const task = testCase.task;
    this.rows.push({
      file: relative(process.cwd(), task.file.filepath).split(sep).join('/'),
      names: names(task),
      duration: Math.round(task.result?.duration ?? 0),
      timeout: task.timeout,
      state: task.result?.state,
    });
  }

  onTestRunEnd() {
    mkdirSync(dirname(TEST_BUDGET_PROFILE_PATH), { recursive: true });
    writeFileSync(TEST_BUDGET_PROFILE_PATH, `${JSON.stringify({ schemaVersion: 1, tests: this.rows })}\n`);
  }
}
