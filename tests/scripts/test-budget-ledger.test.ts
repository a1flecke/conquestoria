import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUDGET_FLOOR_MS,
  buildTestBudgetLedger,
  findProfileBudgetViolations,
  findTestBudgetViolations,
  needsExplicitBudget,
  PROFILE_HEADROOM,
  requiredTimeoutMs,
  shardTimingsDigest,
  suggestedSimTimeoutArgument,
  testBudgetKey,
  VITEST_DEFAULT_TIMEOUT_MS,
  type ProfiledTest,
  type TestBudgetLedger,
} from '../../scripts/test-budget.mjs';
import { SIM_SLOWDOWN_FACTOR, SIM_TIMEOUT_MIN_MS, simTimeout } from '../helpers/sim-timeout';

// The measured test-budget contract (#2085 follow-up): scripts/test-budget.mjs explains it; the runtime half is
// tests/setup/test-budget-guard.ts. This file pins the checked-in data and the pure rules.

const ROOT = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8');
const ledger = JSON.parse(read('scripts/data/test-budget-ledger.json')) as TestBudgetLedger;
const shards = JSON.parse(read('scripts/ci-test-shards.json')) as { source: { commit: string }; files: Record<string, number> };

function row(file: string, names: string[], duration: number, timeout = VITEST_DEFAULT_TIMEOUT_MS, state = 'pass'): ProfiledTest {
  return { file, names, duration, timeout, state };
}

describe('the checked-in test-budget ledger', () => {
  // Skipped while profiling (CI_SHARD_PROFILE=1): that run exists to regenerate both files.
  it.skipIf(process.env.CI_SHARD_PROFILE === '1')('comes from the same profile as the CI shard allocation', () => {
    expect(ledger.schemaVersion).toBe(1);
    expect(ledger.source.commit, 'regenerate both with `yarn test:ci-shards:allocate` (.claude/rules/test-selection.md)')
      .toBe(shards.source.commit);
  });

  // A file added to the allocation by hand, with a typed-in timing, never reaches the ledger, so the guard cannot see
  // it: a 7 s test on the 5 s default reached main that way and broke test-suite-shard-d for everyone (#1993).
  it.skipIf(process.env.CI_SHARD_PROFILE === '1')('matches the allocation as the profile wrote it: no timing was added, changed or removed by hand', () => {
    expect(
      shardTimingsDigest(shards.files),
      'scripts/ci-test-shards.json was edited after its profile. Never hand-edit it: run `yarn test:profile:default`, '
        + 'then `yarn test:ci-shards:allocate`, and commit both regenerated files (.claude/rules/test-selection.md)',
    ).toBe(ledger.source.shardTimingsDigest);
  });

  it('lists only default-discovered test files, each with a duration that needs an explicit budget', () => {
    expect(Object.keys(ledger.tests).length).toBeGreaterThan(0);
    for (const [file, tests] of Object.entries(ledger.tests)) {
      expect(Object.hasOwn(shards.files, file), `${file} is not a default-discovered test file`).toBe(true);
      for (const [key, duration] of Object.entries(tests)) {
        expect(needsExplicitBudget(duration), `${file} > ${key}`).toBe(true);
      }
    }
  });

  it('is enforced for every default-discovered test file and refreshed by the profile and allocation scripts', () => {
    expect(read('vite.config.ts')).toContain("setupFiles: [resolve(__dirname, 'tests/setup/test-budget-guard.ts')]");
    const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['test:profile:default']).toContain('--reporter=./scripts/vitest-test-budget-reporter.mjs');
    expect(scripts['test:ci-shards:allocate']).toContain(
      'node scripts/collect-test-budget-ledger.mjs --input .verification/ci-shard-profile/test-budgets.json --output scripts/data/test-budget-ledger.json',
    );
  });
});

describe('shardTimingsDigest', () => {
  const files = { 'tests/a.test.ts': 120, 'tests/b.test.ts': 3_231 };

  it('ignores key order but changes when a file is added, removed or retimed', () => {
    const digest = shardTimingsDigest(files);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(shardTimingsDigest({ 'tests/b.test.ts': 3_231, 'tests/a.test.ts': 120 })).toBe(digest);
    expect(shardTimingsDigest({ ...files, 'tests/c.test.ts': 1 })).not.toBe(digest);
    expect(shardTimingsDigest({ 'tests/a.test.ts': 120 })).not.toBe(digest);
    expect(shardTimingsDigest({ ...files, 'tests/b.test.ts': 3_232 })).not.toBe(digest);
  });
});

describe('the budget rules', () => {
  it('agree with simTimeout: its floor, and the argument the guard suggests always satisfies it', () => {
    expect(BUDGET_FLOOR_MS).toBe(SIM_TIMEOUT_MIN_MS);
    expect(PROFILE_HEADROOM * 2).toBe(SIM_SLOWDOWN_FACTOR);
    for (const profiled of [1, 1_667, 1_668, 2_500, 2_501, 9_999, 129_310, 396_311]) {
      expect(simTimeout(suggestedSimTimeoutArgument(profiled))).toBeGreaterThanOrEqual(requiredTimeoutMs(profiled));
    }
  });

  it('lists a test exactly when the default timeout lacks the headroom', () => {
    const limit = VITEST_DEFAULT_TIMEOUT_MS / PROFILE_HEADROOM;
    expect(needsExplicitBudget(Math.floor(limit))).toBe(false);
    expect(needsExplicitBudget(Math.ceil(limit + 1))).toBe(true);
    expect(requiredTimeoutMs(2_000)).toBe(BUDGET_FLOOR_MS);
    expect(requiredTimeoutMs(10_000)).toBe(30_000);
  });
});

describe('findTestBudgetViolations', () => {
  const listed = { 'suite > heavy': 4_000, 'suite > fixed': 4_000 };

  it('names a listed test whose declared timeout is too small, with the budget that fixes it', () => {
    const violations = findTestBudgetViolations('tests/x.test.ts', [
      { key: 'suite > heavy', timeout: VITEST_DEFAULT_TIMEOUT_MS },
      { key: 'suite > fixed', timeout: simTimeout(2_000) },
    ], listed);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('tests/x.test.ts > suite > heavy');
    expect(violations[0]).toContain('needs a timeout of at least 15000 ms but declares 5000 ms');
    expect(violations[0]).toContain('simTimeout(2000)');
  });

  it('names a listed test that no longer exists, so a rename cannot drop it from the guard', () => {
    const violations = findTestBudgetViolations('tests/x.test.ts', [{ key: 'suite > fixed', timeout: 60_000 }], listed);
    expect(violations).toEqual([expect.stringContaining('tests/x.test.ts > suite > heavy: listed in')]);
  });

  it('judges a duplicated name by its smallest budget, and ignores files the ledger does not list', () => {
    const duplicated = [{ key: 'suite > heavy', timeout: 60_000 }, { key: 'suite > heavy', timeout: 5_000 }];
    expect(findTestBudgetViolations('tests/x.test.ts', duplicated, { 'suite > heavy': 4_000 })).toHaveLength(1);
    expect(findTestBudgetViolations('tests/y.test.ts', duplicated, undefined)).toEqual([]);
  });
});

describe('buildTestBudgetLedger', () => {
  it('keeps passing tests that need a budget, the slowest of a duplicated name, in a stable order', () => {
    const built = buildTestBudgetLedger([
      row('tests/b.test.ts', ['s', 'slow'], 2_000.4),
      row('tests/b.test.ts', ['s', 'slow'], 3_000),
      row('tests/a.test.ts', ['quick'], 100),
      row('tests/a.test.ts', ['failed'], 9_000, 5_000, 'fail'),
      row('tests/a.test.ts', ['skipped'], 9_000, 5_000, 'skip'),
      row('tests/a.test.ts', ['z'], 1_800),
      row('tests/a.test.ts', ['m'], 1_900),
    ], { commit: 'a'.repeat(40), timingSource: 'test', shardTimingsDigest: 'd' });
    expect(built).toEqual({
      schemaVersion: 1,
      source: { commit: 'a'.repeat(40), timingSource: 'test', shardTimingsDigest: 'd' },
      tests: { 'tests/a.test.ts': { m: 1_900, z: 1_800 }, 'tests/b.test.ts': { [testBudgetKey(['s', 'slow'])]: 3_000 } },
    });
    expect(Object.keys(built.tests)).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
  });

  it('reports at generation time the listed tests whose profiled budget is already too small', () => {
    const rows = [row('tests/a.test.ts', ['heavy'], 4_000), row('tests/a.test.ts', ['sized'], 4_000, simTimeout(2_000))];
    const built = buildTestBudgetLedger(rows, { commit: 'a'.repeat(40), timingSource: 'test', shardTimingsDigest: 'd' });
    expect(findProfileBudgetViolations(rows, built)).toEqual([expect.stringContaining('tests/a.test.ts > heavy:')]);
  });
});
