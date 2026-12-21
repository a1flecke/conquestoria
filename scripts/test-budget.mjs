/**
 * The measured test-budget contract (#2085 follow-up).
 *
 * A test's timeout is a wall-clock budget, but the work it does is fixed and deterministic. A test that is cheap on an
 * idle host takes several times longer on this shared host or a CI shard, so one that does real work on Vitest's 5 s
 * default passes for its author and later fails someone else's push. The syntactic scan in
 * `tests/helpers/heavy-sim-scan.ts` only sees one shape (a long loop of turns); every flake fixed by hand in December
 * 2026 had another shape.
 *
 * So heavy tests are found by measurement. `yarn test:profile:default` records every test's duration and declared
 * timeout (`scripts/vitest-test-budget-reporter.mjs`); `yarn test:ci-shards:allocate` writes the tests that need more
 * than the default into `scripts/data/test-budget-ledger.json`, from the same run and stamped with the same commit as
 * `scripts/ci-test-shards.json`. The guard (`tests/setup/test-budget-guard.ts`) compares each listed test's declared
 * timeout, read from Vitest itself, with the ledger on every run. That comparison never measures time, so it gives the
 * same answer on an idle laptop and on a saturated host.
 *
 * The ledger only knows the tests a profile measured, so the shard allocation must come from that same profile. A
 * test file added to `ci-test-shards.json` by hand, with a typed-in timing, is invisible to the guard: that is how a
 * 7 s test on the 5 s default reached main (#1993). The ledger therefore records `shardTimingsDigest`, a digest of
 * the allocation's `files` table as the profile wrote it, and `tests/scripts/test-budget-ledger.test.ts` fails when
 * the checked-in table no longer matches it.
 */

import { createHash } from 'node:crypto';

/** Vitest's own default `testTimeout`; this repo never raises it globally (#608). */
export const VITEST_DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Headroom over a duration measured in a full-suite profile run. Such a run already carries a whole suite's worker
 * contention (about twice a solo run), so 3x here matches `simTimeout`'s 6x over a solo run.
 */
export const PROFILE_HEADROOM = 3;

/** The smallest explicit budget; equal to `SIM_TIMEOUT_MIN_MS` (`tests/helpers/sim-timeout.ts`). */
export const BUDGET_FLOOR_MS = 15_000;

export function requiredTimeoutMs(profiledMs) {
  return Math.max(BUDGET_FLOOR_MS, Math.ceil(profiledMs * PROFILE_HEADROOM));
}

export function needsExplicitBudget(profiledMs) {
  return profiledMs * PROFILE_HEADROOM > VITEST_DEFAULT_TIMEOUT_MS;
}

export function testBudgetKey(names) {
  return names.join(' > ');
}

/** The `simTimeout` argument that satisfies a profiled duration: its 6x solo factor gives 3x the profiled time. */
export function suggestedSimTimeoutArgument(profiledMs) {
  return Math.ceil(profiledMs / 2);
}

export function findTestBudgetViolations(file, collected, ledgerForFile) {
  if (!ledgerForFile) return [];
  const timeouts = new Map();
  for (const test of collected) timeouts.set(test.key, Math.min(timeouts.get(test.key) ?? Infinity, test.timeout));
  const violations = [];
  for (const [key, profiledMs] of Object.entries(ledgerForFile)) {
    const declared = timeouts.get(key);
    const required = requiredTimeoutMs(profiledMs);
    if (declared === undefined) {
      violations.push(`${file} > ${key}: listed in scripts/data/test-budget-ledger.json but no such test exists `
        + '(renamed or removed); re-profile and re-allocate (.claude/rules/test-selection.md).');
    } else if (declared < required) {
      violations.push(`${file} > ${key}: took ${profiledMs} ms in the profile, so it needs a timeout of at least `
        + `${required} ms but declares ${declared} ms. Give it simTimeout(${suggestedSimTimeoutArgument(profiledMs)}) `
        + 'with a comment citing the profile, or make it cheaper and re-profile.');
    }
  }
  return violations;
}

/**
 * The ledger from a profile: every passing test whose measured duration needs an explicit budget. A duplicated key
 * keeps its slowest duration.
 */
export function buildTestBudgetLedger(rows, source) {
  const tests = {};
  for (const row of rows) {
    if (row.state !== 'pass' || !needsExplicitBudget(row.duration)) continue;
    const key = testBudgetKey(row.names);
    const forFile = (tests[row.file] ??= {});
    forFile[key] = Math.max(forFile[key] ?? 0, Math.ceil(row.duration));
  }
  const sorted = {};
  for (const file of Object.keys(tests).sort()) {
    sorted[file] = Object.fromEntries(Object.entries(tests[file]).sort(([a], [b]) => a.localeCompare(b)));
  }
  return { schemaVersion: 1, source, tests: sorted };
}

/** Listed tests whose budget, as the profile run itself declared it, is already too small. */
export function findProfileBudgetViolations(rows, ledger) {
  const byFile = new Map();
  for (const row of rows) {
    const list = byFile.get(row.file) ?? [];
    list.push({ key: testBudgetKey(row.names), timeout: row.timeout });
    byFile.set(row.file, list);
  }
  return Object.keys(ledger.tests).flatMap(file => findTestBudgetViolations(file, byFile.get(file) ?? [], ledger.tests[file]));
}

/** A digest of a shard allocation's `files` table (path -> profiled ms), independent of key order. */
export function shardTimingsDigest(files) {
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}
