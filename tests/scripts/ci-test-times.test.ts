import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  compareCITestTimeSummaries,
  createAIRoundAuditClassifier,
  createAIRoundClassifier,
  createStrictAIRoundClassifier,
  HISTORIC_CLASSIFIER_LIMITATIONS,
  HISTORIC_CLASSIFIER_NAME,
  mergeTimeIntervals,
  MIN_CI_COMPARISON_RUNS,
  readCIRunEvidence,
  REQUIRED_CI_SHARDS,
  summarizeCITestTimes,
  validateCIRunsForComparison,
  type CIRunEvidence,
} from './ci-test-times';

/**
 * #1934 / #2444 CI test-time baseline. The summary itself is opt-in: download the shard evidence of at least three
 * successful main runs with all five shards, one directory per run, and point `CI_TEST_TIMES_DIR` at their parent.
 *
 *   gh run download <run-id> -p 'test-suite-shard-*-evidence' -D <dir>/<run-id>
 *   CI_TEST_TIMES_DIR=<dir> ./scripts/run-with-mise.sh yarn vitest run tests/scripts/ci-test-times.test.ts
 *
 * It writes `.verification/ci-test-times.json`.
 */

const REPO_ROOT = process.cwd();

function run(runId: string, shardElapsedMs: Record<string, number>, fileMs: Record<string, number>): CIRunEvidence {
  return { runId, shardElapsedMs, fileMs };
}

function allFiveShards(overrides: Partial<Record<(typeof REQUIRED_CI_SHARDS)[number], number>> = {}): Record<string, number> {
  return {
    'test-suite-shard-a': 120_000,
    'test-suite-shard-b': 150_000,
    'test-suite-shard-c': 140_000,
    'test-suite-shard-d': 160_000,
    'test-suite-shard-corpus': 90_000,
    ...overrides,
  };
}

describe('interval merging (no double counting of nested or overlapping spans)', () => {
  it('merges overlapping and nested intervals so wall span never double-counts concurrent work', () => {
    // Worker spans: [0, 100] (100ms), [40, 140] (100ms), nested [50, 80] (30ms), disjoint [200, 260] (60ms).
    // Naive sum = 290ms; actual union wall time = 140 + 60 = 200ms; overlap = 90ms.
    expect(mergeTimeIntervals([
      { startMs: 200, endMs: 260 },
      { startMs: 40, endMs: 140 },
      { startMs: 50, endMs: 80 },
      { startMs: 0, endMs: 100 },
    ])).toEqual({
      unionMs: 200,
      summedMs: 290,
      overlapMs: 90,
      intervalCount: 4,
    });
  });

  it('returns zeroes for an empty interval list', () => {
    expect(mergeTimeIntervals([])).toEqual({
      unionMs: 0,
      summedMs: 0,
      overlapMs: 0,
      intervalCount: 0,
    });
  });

  it('rejects reversed or non-finite intervals', () => {
    expect(() => mergeTimeIntervals([{ startMs: 50, endMs: 20 }])).toThrow(/nondecreasing/);
  });
});

describe('CI test-time summary', () => {
  it('takes each run\'s slowest shard as its critical path, then the median over runs', () => {
    const summary = summarizeCITestTimes([
      run('1', { a: 300_000, b: 400_000 }, {}),
      run('2', { a: 500_000, b: 200_000 }, {}),
      run('3', { a: 100_000, b: 450_000 }, {}),
    ], () => false);
    expect(summary.criticalPath).toEqual({
      perRunSeconds: [400, 500, 450], medianSeconds: 450, slowestShardPerRun: ['b', 'a', 'b'],
    });
    expect(summary.sampleCount).toBe(3);
  });

  it('sums each file\'s median over runs, splits AI files and reports per-directory totals', () => {
    const summary = summarizeCITestTimes([
      run('1', { a: 1 }, { 'tests/engine/ai/tactics.test.ts': 10_000, 'tests/adapters/ui.test.ts': 1_000 }),
      run('2', { a: 1 }, { 'tests/engine/ai/tactics.test.ts': 30_000, 'tests/adapters/ui.test.ts': 3_000 }),
      run('3', { a: 1 }, { 'tests/engine/ai/tactics.test.ts': 20_000, 'tests/adapters/ui.test.ts': 2_000 }),
    ], file => file === 'tests/engine/ai/tactics.test.ts');
    expect(summary.allTests).toEqual({ files: 2, seconds: 22 });
    expect(summary.aiTests).toEqual({ files: 1, seconds: 20, share: 0.909 });
    expect(summary.heaviest[0]).toEqual({ file: 'tests/engine/ai/tactics.test.ts', seconds: 20, ai: true });
    expect(summary.byDirectory).toEqual([
      { directory: 'tests/engine/ai', files: 1, seconds: 20, share: 0.909 },
      { directory: 'tests/adapters', files: 1, seconds: 2, share: 0.091 },
    ]);
  });

  it('reads a downloaded run with overlapping parallel files without double-counting wall span', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-evidence-'));
    try {
      const evidence = join(dir, 'test-suite-shard-a-evidence');
      mkdirSync(join(evidence, 'ci-timing'), { recursive: true });
      mkdirSync(join(evidence, 'vitest-results'), { recursive: true });
      writeFileSync(join(evidence, 'ci-timing', 'test-suite-shard-a.json'), JSON.stringify({
        commit: 'abc1234',
        startedAtEpochMs: 0,
        completedAtEpochMs: 1234,
        elapsedMs: 1234,
      }));
      // Two concurrent worker files overlapping over [200, 350]:
      // summed = 250 + 250 = 500ms; merged wall span = [100, 450] = 350ms; overlap = 150ms;
      // startup/overhead = 1234 - 350 = 884ms.
      writeFileSync(join(evidence, 'vitest-results', 'test-suite-shard-a.json'), JSON.stringify({
        testResults: [
          { name: '/home/runner/work/repo/repo/tests/x/y.test.ts', startTime: 100, endTime: 350 },
          { name: '/home/runner/work/repo/repo/tests/x/z.test.ts', startTime: 200, endTime: 450 },
        ],
      }));
      expect(readCIRunEvidence('9', dir)).toEqual({
        runId: '9',
        commit: 'abc1234',
        shardElapsedMs: { 'test-suite-shard-a': 1234 },
        fileMs: { 'tests/x/y.test.ts': 250, 'tests/x/z.test.ts': 250 },
        shardDetails: {
          'test-suite-shard-a': {
            shard: 'test-suite-shard-a',
            commit: 'abc1234',
            elapsedMs: 1234,
            startedAtEpochMs: 0,
            completedAtEpochMs: 1234,
            fileCount: 2,
            mergedFileWallMs: 350,
            summedFileMs: 500,
            overlapMs: 150,
            startupAndOverheadMs: 884,
          },
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires at least three runs with all five required shards for CI comparisons', () => {
    expect(MIN_CI_COMPARISON_RUNS).toBe(3);
    expect(() => validateCIRunsForComparison([
      run('1', allFiveShards(), {}),
      run('2', allFiveShards(), {}),
    ])).toThrow(/at least 3 runs/);

    const missingCorpus = allFiveShards();
    delete missingCorpus['test-suite-shard-corpus'];
    expect(() => validateCIRunsForComparison([
      run('1', allFiveShards(), {}),
      run('2', missingCorpus, {}),
      run('3', allFiveShards(), {}),
    ])).toThrow(/test-suite-shard-corpus/);

    expect(() => validateCIRunsForComparison([
      run('1', allFiveShards(), {}),
      run('2', allFiveShards(), {}),
      run('3', allFiveShards(), {}),
    ])).not.toThrow();
  });
});

describe('AI-round classifier and reclassification guard (#2444)', () => {
  const drivesAIRound = createAIRoundClassifier(REPO_ROOT);
  const strictDrivesAIRound = createStrictAIRoundClassifier(REPO_ROOT);
  const auditAIRound = createAIRoundAuditClassifier(REPO_ROOT);

  it('counts a test that reaches the AI only through a fixture it imports', () => {
    // ai-production-continuity imports ai-production-continuity-campaign, which imports ai-playability-fixture.
    expect(drivesAIRound('tests/simulation/ai-production-continuity.test.ts')).toBe(true);
    expect(strictDrivesAIRound('tests/simulation/ai-production-continuity.test.ts')).toBe(true);
  });

  it('counts a test that plays world rounds through processTurn', () => {
    expect(drivesAIRound('tests/systems/minor-civ-league-longrun.test.ts')).toBe(true);
    expect(strictDrivesAIRound('tests/systems/minor-civ-league-longrun.test.ts')).toBe(true);
  });

  it('does not count a test with no AI or world round anywhere in its imports', () => {
    expect(drivesAIRound('tests/scripts/ci-test-shard-allocation.test.ts')).toBe(false);
    expect(strictDrivesAIRound('tests/scripts/ci-test-shard-allocation.test.ts')).toBe(false);
  });

  it('documents the historic classifier limitations on real string-only and setup-only repo tests', () => {
    // architecture-boundaries.test.ts mentions `from '@/engine/ai/...'` only inside a test fixture string literal.
    expect(auditAIRound('tests/application/architecture-boundaries.test.ts')).toEqual({
      drivesAIRound: false,
      historicMatch: true,
      reason: 'string-or-comment-only',
    });
    // start-viability.queries.test.ts imports only `initializeScenario` from ai-playability-fixture.
    expect(auditAIRound('tests/domain/world/start-viability.queries.test.ts')).toEqual({
      drivesAIRound: false,
      historicMatch: true,
      reason: 'setup-only-fixture-import',
    });
  });

  it('proves that reclassifying a string-only AI test cannot be reported as a time saving', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'ci-reclassify-'));
    try {
      mkdirSync(join(tempRoot, 'tests/application'), { recursive: true });
      mkdirSync(join(tempRoot, 'tests/engine/ai'), { recursive: true });
      writeFileSync(
        join(tempRoot, 'tests/application/string-only.test.ts'),
        `const sampleSource = "import { planTheaterOffensive } from '@/engine/ai/ai-theater-planner';\\n";\nexport const len = sampleSource.length;\n`,
      );
      writeFileSync(
        join(tempRoot, 'tests/engine/ai/real-ai.test.ts'),
        `import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';\nexport const fn = processNonHumanMajorRound;\n`,
      );

      const historic = createAIRoundClassifier(tempRoot);
      const strict = createStrictAIRoundClassifier(tempRoot);
      const audit = createAIRoundAuditClassifier(tempRoot);

      expect(historic('tests/application/string-only.test.ts')).toBe(true);
      expect(strict('tests/application/string-only.test.ts')).toBe(false);
      expect(audit('tests/application/string-only.test.ts')).toEqual({
        drivesAIRound: false,
        historicMatch: true,
        reason: 'string-or-comment-only',
      });

      const runs: CIRunEvidence[] = [
        run('1', allFiveShards({ 'test-suite-shard-d': 180_000 }), {
          'tests/application/string-only.test.ts': 12_000,
          'tests/engine/ai/real-ai.test.ts': 20_000,
        }),
        run('2', allFiveShards({ 'test-suite-shard-d': 190_000 }), {
          'tests/application/string-only.test.ts': 12_000,
          'tests/engine/ai/real-ai.test.ts': 20_000,
        }),
        run('3', allFiveShards({ 'test-suite-shard-d': 185_000 }), {
          'tests/application/string-only.test.ts': 12_000,
          'tests/engine/ai/real-ai.test.ts': 20_000,
        }),
      ];

      const withHistoric = summarizeCITestTimes(runs, historic, 15, {
        classifierName: HISTORIC_CLASSIFIER_NAME,
        auditClassifier: audit,
      });
      const withStrict = summarizeCITestTimes(runs, strict, 15, {
        classifierName: 'strict-code-v1',
      });
      expect(withHistoric.historicClassifier.limitations).toEqual(HISTORIC_CLASSIFIER_LIMITATIONS);

      // Lower classification count (2 -> 1 file, 32s -> 20s) on identical runs...
      expect(withHistoric.aiTests).toEqual({ files: 2, seconds: 32, share: 1 });
      expect(withStrict.aiTests).toEqual({ files: 1, seconds: 20, share: 0.625 });
      expect(withHistoric.historicClassifier.audit).toEqual({
        strictFiles: 1,
        strictSeconds: 20,
        strictShare: 0.625,
        reclassifiedFiles: 1,
        reclassifiedSeconds: 12,
        falsePositives: [
          { file: 'tests/application/string-only.test.ts', seconds: 12, reason: 'string-or-comment-only' },
        ],
      });

      // ...MUST report zero real time saving and flag reclassificationOnly.
      const comparison = compareCITestTimeSummaries(withHistoric, withStrict);
      expect(comparison).toEqual({
        baselineRuns: 3,
        candidateRuns: 3,
        classifierChanged: true,
        criticalPathDeltaSeconds: 0,
        allTestsDeltaSeconds: 0,
        classifiedAIDeltaSeconds: -12,
        reportedCriticalPathSavingSeconds: 0,
        reportedTotalWorkSavingSeconds: 0,
        reclassificationOnly: true,
      });
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!process.env.CI_TEST_TIMES_DIR)('CI test-time baseline from downloaded evidence (#1934, #2444)', () => {
  it('summarizes at least three runs with all five required shards', () => {
    const root = resolve(process.env.CI_TEST_TIMES_DIR!);
    const runs = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => readCIRunEvidence(entry.name, join(root, entry.name)));
    validateCIRunsForComparison(runs);
    const summary = summarizeCITestTimes(runs, createAIRoundClassifier(REPO_ROOT), 15, {
      auditClassifier: createAIRoundAuditClassifier(REPO_ROOT),
    });
    mkdirSync(resolve(REPO_ROOT, '.verification'), { recursive: true });
    writeFileSync(resolve(REPO_ROOT, '.verification/ci-test-times.json'), `${JSON.stringify(summary, null, 2)}\n`);
  });
});

