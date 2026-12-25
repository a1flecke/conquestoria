import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createAIRoundClassifier,
  readCIRunEvidence,
  summarizeCITestTimes,
  type CIRunEvidence,
} from './ci-test-times';

/**
 * #1934 Phase 0 test-time baseline. The summary itself is opt-in: download the shard evidence of several main runs,
 * one directory per run, and point `CI_TEST_TIMES_DIR` at their parent.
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
  });

  it('sums each file\'s median over runs and splits out the files that drive an AI round', () => {
    const summary = summarizeCITestTimes([
      run('1', { a: 1 }, { 'tests/engine/ai.test.ts': 10_000, 'tests/ui.test.ts': 1_000 }),
      run('2', { a: 1 }, { 'tests/engine/ai.test.ts': 30_000, 'tests/ui.test.ts': 3_000 }),
      run('3', { a: 1 }, { 'tests/engine/ai.test.ts': 20_000, 'tests/ui.test.ts': 2_000 }),
    ], file => file === 'tests/engine/ai.test.ts');
    expect(summary.allTests).toEqual({ files: 2, seconds: 22 });
    expect(summary.aiTests).toEqual({ files: 1, seconds: 20, share: 0.909 });
    expect(summary.heaviest[0]).toEqual({ file: 'tests/engine/ai.test.ts', seconds: 20, ai: true });
  });

  it('reads a downloaded run, keyed by repository-relative test path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-evidence-'));
    const evidence = join(dir, 'test-suite-shard-a-evidence');
    mkdirSync(join(evidence, 'ci-timing'), { recursive: true });
    mkdirSync(join(evidence, 'vitest-results'), { recursive: true });
    writeFileSync(join(evidence, 'ci-timing', 'test-suite-shard-a.json'), JSON.stringify({ elapsedMs: 1234 }));
    writeFileSync(join(evidence, 'vitest-results', 'test-suite-shard-a.json'), JSON.stringify({
      testResults: [{ name: '/home/runner/work/repo/repo/tests/x/y.test.ts', startTime: 100, endTime: 350 }],
    }));
    expect(readCIRunEvidence('9', dir)).toEqual({
      runId: '9', shardElapsedMs: { 'test-suite-shard-a': 1234 }, fileMs: { 'tests/x/y.test.ts': 250 },
    });
  });
});

describe('AI-round classifier', () => {
  const drivesAIRound = createAIRoundClassifier(REPO_ROOT);

  it('counts a test that reaches the AI only through a fixture it imports', () => {
    // ai-production-continuity imports ai-production-continuity-campaign, which imports ai-playability-fixture.
    expect(drivesAIRound('tests/simulation/ai-production-continuity.test.ts')).toBe(true);
  });

  it('counts a test that plays world rounds through processTurn', () => {
    expect(drivesAIRound('tests/systems/minor-civ-league-longrun.test.ts')).toBe(true);
  });

  it('does not count a test with no AI or world round anywhere in its imports', () => {
    expect(drivesAIRound('tests/scripts/ci-test-shard-allocation.test.ts')).toBe(false);
  });
});

describe.skipIf(!process.env.CI_TEST_TIMES_DIR)('CI test-time baseline from downloaded evidence (#1934)', () => {
  it('summarizes every downloaded run', () => {
    const root = resolve(process.env.CI_TEST_TIMES_DIR!);
    const runs = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => readCIRunEvidence(entry.name, join(root, entry.name)));
    expect(runs.length, 'download at least three main runs').toBeGreaterThanOrEqual(3);
    const summary = summarizeCITestTimes(runs, createAIRoundClassifier(REPO_ROOT));
    mkdirSync(resolve(REPO_ROOT, '.verification'), { recursive: true });
    writeFileSync(resolve(REPO_ROOT, '.verification/ci-test-times.json'), `${JSON.stringify(summary, null, 2)}\n`);
  });
});
