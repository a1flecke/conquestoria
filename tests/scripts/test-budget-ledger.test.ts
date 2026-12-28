import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  candidateFromFix,
  caseId,
  classifyFix,
  compareSummaries,
  dominantCommit,
  oldRangesFromDiff,
  parseNameStatus,
  stratify,
  summarize,
  taskPrompt,
  validateCases,
  type BugReplayCase,
} from '../../scripts/evals/bug-replay-lib.mjs';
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
  // The ledger finds a test by its name, so a round count in the name made every full-length sweep look renamed (#2571).
  it('names every deep-sweep test the same at both lengths', () => {
    const script = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts['test:deep-sweeps'] ?? '';
    const files = script.match(/tests\/\S+\.test\.ts/g) ?? [];
    expect(files.length).toBeGreaterThan(3);
    const lengthInName = files.flatMap(file => [...read(file).matchAll(/^\s*(?:it|describe)\(`([^`]*)`/gm)]
      .map(match => match[1]!).filter(title => /\$\{(?!name\})/.test(title)).map(title => `${file}: ${title}`));
    expect(lengthInName).toEqual([]);
  });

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
    // Read by the budget guard, the shard contract and the corpus cache (tests/helpers/state-corpus.ts).
    expect(scripts['test:profile:default']).toContain(' CI_SHARD_PROFILE=1 ');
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

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function makeCase(id: string, bugClass: string): BugReplayCase {
  return {
    id,
    bugClass,
    fixSha: SHA_A,
    fixSubject: 'fix: x',
    introSha: SHA_B,
    introSubject: 'feat: x',
    task: 'Build x',
    testFiles: ['tests/x.test.ts'],
    srcFiles: ['src/x.ts'],
  };
}

describe('#2009 bug-replay: mining', () => {
  it('parses name-status rows and keeps the new path of a rename', () => {
    expect(parseNameStatus('M\tsrc/a.ts\nA\ttests/a.test.ts\nR100\tsrc/old.ts\tsrc/new.ts\n\n')).toEqual([
      { status: 'M', path: 'src/a.ts' },
      { status: 'A', path: 'tests/a.test.ts' },
      { status: 'R', path: 'src/new.ts' },
    ]);
  });

  it('accepts a small fix that moved a test with its source', () => {
    const files = parseNameStatus('M\tsrc/systems/a.ts\nM\ttests/systems/a.test.ts');
    expect(candidateFromFix({ subject: 'fix(ai): settle once', files, changedLines: 40 })).toEqual({
      testFiles: ['tests/systems/a.test.ts'],
      srcFiles: ['src/systems/a.ts'],
    });
  });

  it.each([
    ['a mass refactor subject', 'fix(types): make state readonly (part 9)', 'M\tsrc/a.ts\nM\ttests/a.test.ts', 40],
    ['no test file', 'fix: thing', 'M\tsrc/a.ts', 40],
    ['no source file', 'fix: thing', 'M\ttests/a.test.ts', 40],
    ['too many test files', 'fix: thing', 'M\tsrc/a.ts\nM\ttests/a.test.ts\nM\ttests/b.test.ts\nM\ttests/c.test.ts\nM\ttests/d.test.ts', 40],
    ['too many changed lines', 'fix: thing', 'M\tsrc/a.ts\nM\ttests/a.test.ts', 601],
    ['only a deleted test', 'fix: thing', 'M\tsrc/a.ts\nD\ttests/a.test.ts', 40],
  ])('rejects %s', (_reason, subject, nameStatus, changedLines) => {
    expect(candidateFromFix({ subject, files: parseNameStatus(nameStatus), changedLines })).toBeNull();
  });

  it('picks the commit that owns most blamed lines, ties broken by sha', () => {
    const header = (sha: string, line: number) => `${sha} ${line} ${line} 1\nauthor x\n\tcode`;
    const porcelain = [header(SHA_B, 1), header(SHA_A, 2), header(SHA_B, 3), header(SHA_A, 4)].join('\n');
    expect(dominantCommit(porcelain)).toEqual({ sha: SHA_A, count: 2 });
    expect(dominantCommit([header(SHA_B, 1), header(SHA_B, 2), header(SHA_A, 3)].join('\n'))).toEqual({ sha: SHA_B, count: 2 });
    expect(dominantCommit('no headers here')).toBeNull();
  });

  it('reads old-side ranges from a zero-context diff and skips pure additions', () => {
    const diff = ['@@ -10,3 +10,2 @@', '@@ -20 +19 @@', '@@ -30,0 +31,4 @@'].join('\n');
    expect(oldRangesFromDiff(diff)).toEqual([[10, 12], [20, 20]]);
  });

  it('builds a stable id from the fix sha and subject', () => {
    expect(caseId(SHA_A, 'fix(ai): Never settles on islands!')).toBe('aaaaaaaa-never-settles-on-islands');
  });
});

describe('#2009 bug-replay: classes and stratification', () => {
  it.each([
    ['fix(hotseat): viewer sees hidden state', 'hot-seat-leak'],
    ['fix(hex): distance wrong across the wrap seam', 'map-wrap'],
    ['fix: the preview disagrees with the executor', 'preview-executor'],
    ['fix(save): reload loses the queue', 'save-reload'],
    ['fix(ai): idle settler never founds', 'ai-usage'],
    ['fix: a thing about fonts', 'other'],
  ])('classifies "%s" as %s', (subject, bugClass) => {
    expect(classifyFix({ subject })).toBe(bugClass);
  });

  it('spreads a limit over the classes before repeating one', () => {
    const cases = [
      makeCase('a-1', 'ai-usage'), makeCase('a-2', 'ai-usage'), makeCase('a-3', 'ai-usage'),
      makeCase('m-1', 'map-wrap'), makeCase('s-1', 'save-reload'),
    ];
    expect(stratify(cases, 3).map(entry => entry.id)).toEqual(['a-1', 'm-1', 's-1']);
    expect(stratify(cases, 99)).toHaveLength(5);
  });
});

describe('#2009 bug-replay: dataset schema', () => {
  it('accepts a well-formed case list', () => {
    expect(validateCases([makeCase('a', 'ai-usage')])).toEqual([]);
  });

  it('reports missing fields, unknown classes and duplicate ids', () => {
    const broken = [{ ...makeCase('dup', 'ai-usage'), task: '' }, makeCase('dup', 'nonsense')];
    expect(validateCases(broken)).toEqual([
      'case[0]: missing task',
      'case[1]: unknown bugClass nonsense',
      'case[1]: duplicate id dup',
    ]);
    expect(validateCases({})).toEqual(['cases.json must be an array']);
  });

  it('gives the agent the task and never names the later fix', () => {
    const prompt = taskPrompt(makeCase('a', 'ai-usage'));
    expect(prompt).toContain('Build x');
    expect(prompt).not.toContain(SHA_A);
    expect(prompt).not.toContain('tests/x.test.ts');
  });
});

describe('#2009 bug-replay: scoring and A/B comparison', () => {
  const runA = [
    { id: '1', bugClass: 'ai-usage', passed: true, wallMs: 1000, tokens: 100 },
    { id: '2', bugClass: 'ai-usage', passed: false, wallMs: 3000, tokens: 300 },
    { id: '3', bugClass: 'map-wrap', passed: true, wallMs: 2000 },
  ];

  it('summarizes pass rate per class, mean tokens over runs that report them, and mean wall time', () => {
    expect(summarize(runA)).toEqual({
      total: 3,
      passed: 2,
      passRate: 66.7,
      agentErrors: 0,
      meanTokens: 200,
      meanWallMs: 2000,
      byClass: {
        'ai-usage': { total: 2, passed: 1, passRate: 50 },
        'map-wrap': { total: 1, passed: 1, passRate: 100 },
      },
    });
  });

  it('counts runs where the agent command itself failed, so a broken agent is not read as a 0% score', () => {
    const broken = [
      { id: '1', bugClass: 'other', passed: false, agentError: true },
      { id: '2', bugClass: 'other', passed: false, agentError: true },
      { id: '3', bugClass: 'other', passed: false },
    ];
    expect(summarize(broken)).toMatchObject({ total: 3, passed: 0, agentErrors: 2 });
  });

  it('has no token mean when no run reported tokens, and a zero rate for an empty run', () => {
    expect(summarize([{ id: '1', bugClass: 'other', passed: true }]).meanTokens).toBeNull();
    expect(summarize([])).toMatchObject({ total: 0, passRate: 0, meanWallMs: 0 });
  });

  it('reports B minus A, per class too, and a class missing from one side counts as 0%', () => {
    const runB = [
      { id: '1', bugClass: 'ai-usage', passed: true, wallMs: 500, tokens: 50 },
      { id: '2', bugClass: 'ai-usage', passed: true, wallMs: 500, tokens: 50 },
      { id: '4', bugClass: 'save-reload', passed: false, wallMs: 500, tokens: 50 },
    ];
    expect(compareSummaries(summarize(runA), summarize(runB))).toEqual({
      passRate: 0,
      meanTokens: -150,
      meanWallMs: -1500,
      byClass: { 'ai-usage': 50, 'map-wrap': -100, 'save-reload': 0 },
    });
  });
});
