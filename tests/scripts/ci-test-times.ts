import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, resolve, sep } from 'node:path';

/**
 * #1934 Phase 0: test-time baselines from CI's own evidence.
 *
 * Every CI shard job uploads `test-suite-shard-<x>-evidence`, holding the Vitest JSON reporter output
 * (`vitest-results/<shard>.json`: each file's start and end time) and the test step's elapsed time
 * (`ci-timing/<shard>.json`). From several main runs this module derives:
 *
 *  - the **CI critical path**: per run, the slowest shard's test step; then the median over runs;
 *  - **per-file test time**: each file's median duration over runs;
 *  - **AI test time**: the same, summed over the files that drive an AI or world round (`drivesAIRound`).
 *
 * CI hardware varies run to run, so take at least three runs and compare medians, never one run.
 */

/** Entry points that play an AI or world round: major civs, city-states, barbarians, pirates. */
export const AI_ROUND_PATTERN = new RegExp([
  'processNonHumanMajorRound', 'runAICampaign', 'ai-playability-fixture', 'processPreparedAITurn', 'processPreparedAITurnInPlace',
  'runCompletedRound', String.raw`processTurn\b`, `from '@/ai/`,
].join('|'));

const RELATIVE_IMPORT = /from '(\.{1,2}\/[^']+)'/g;

/**
 * A test file drives the AI if it, or any test helper it imports (followed transitively through relative imports
 * that stay under `tests/`), names an AI or world-round entry point. Following helpers matters: most campaign tests
 * reach the AI only through a fixture.
 */
export function createAIRoundClassifier(repoRoot: string) {
  const testsRoot = resolve(repoRoot, 'tests');
  const memo = new Map<string, boolean>();
  const resolveImport = (fromFile: string, spec: string): string | null => {
    for (const candidate of [`${spec}.ts`, `${spec}.tsx`, join(spec, 'index.ts'), spec]) {
      const path = normalize(join(dirname(fromFile), candidate));
      if (path.startsWith(testsRoot + sep) && existsSync(path) && statSync(path).isFile()) return path;
    }
    return null;
  };
  const visit = (path: string, onStack: Set<string>): boolean => {
    const known = memo.get(path);
    if (known !== undefined) return known;
    if (onStack.has(path)) return false;
    onStack.add(path);
    const text = readFileSync(path, 'utf8');
    let drives = AI_ROUND_PATTERN.test(text);
    for (const match of drives ? [] : text.matchAll(RELATIVE_IMPORT)) {
      const target = resolveImport(path, match[1]!);
      if (target && visit(target, onStack)) {
        drives = true;
        break;
      }
    }
    onStack.delete(path);
    memo.set(path, drives);
    return drives;
  };
  return (testFile: string): boolean => {
    const path = resolve(repoRoot, testFile);
    return existsSync(path) && visit(path, new Set());
  };
}

export interface CIRunEvidence {
  runId: string;
  /** Test step elapsed time per shard, in milliseconds. */
  shardElapsedMs: Record<string, number>;
  /** Duration per test file (repository-relative), in milliseconds. */
  fileMs: Record<string, number>;
}

interface VitestReport { testResults: Array<{ name: string; startTime: number; endTime: number }> }

/** Reads one run's downloaded shard evidence (`gh run download <id> -p 'test-suite-shard-*-evidence'`). */
export function readCIRunEvidence(runId: string, dir: string): CIRunEvidence {
  const shardElapsedMs: Record<string, number> = {};
  const fileMs: Record<string, number> = {};
  for (const evidence of readdirSync(dir).filter(name => name.endsWith('-evidence')).sort()) {
    const shard = evidence.slice(0, -'-evidence'.length);
    const timing = JSON.parse(readFileSync(join(dir, evidence, 'ci-timing', `${shard}.json`), 'utf8')) as {
      elapsedMs: number;
    };
    shardElapsedMs[shard] = timing.elapsedMs;
    const report = JSON.parse(readFileSync(join(dir, evidence, 'vitest-results', `${shard}.json`), 'utf8')) as
      VitestReport;
    for (const result of report.testResults) {
      const at = result.name.lastIndexOf('/tests/');
      if (at < 0) throw new Error(`ci evidence: ${result.name} is not under tests/`);
      fileMs[result.name.slice(at + 1)] = result.endTime - result.startTime;
    }
  }
  if (Object.keys(shardElapsedMs).length === 0) throw new Error(`ci evidence: no shard evidence in ${dir}`);
  return { runId, shardElapsedMs, fileMs };
}

export interface CITestTimeSummary {
  runs: string[];
  /** Per run, the slowest shard's test step (seconds), and the median of those. */
  criticalPath: { perRunSeconds: number[]; medianSeconds: number; slowestShardPerRun: string[] };
  /** Median per file over runs, summed (seconds). Files run in parallel, so this is test time, not wall time. */
  allTests: { files: number; seconds: number };
  aiTests: { files: number; seconds: number; share: number };
  /** The heaviest files, median seconds, with whether each drives an AI round. */
  heaviest: Array<{ file: string; seconds: number; ai: boolean }>;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const seconds = (ms: number): number => Math.round(ms / 100) / 10;

export function summarizeCITestTimes(
  runs: readonly CIRunEvidence[],
  drivesAIRound: (file: string) => boolean,
  heaviestCount = 15,
): CITestTimeSummary {
  if (runs.length === 0) throw new Error('ci test times: no runs');
  const perRun = runs.map(run => {
    const [shard, ms] = Object.entries(run.shardElapsedMs).sort((a, b) => b[1] - a[1])[0]!;
    return { shard, ms };
  });
  const files = [...new Set(runs.flatMap(run => Object.keys(run.fileMs)))].sort();
  const fileMedianMs = new Map(files.map(file => [
    file,
    median(runs.map(run => run.fileMs[file]).filter((ms): ms is number => ms !== undefined)),
  ]));
  const total = [...fileMedianMs.values()].reduce((sum, ms) => sum + ms, 0);
  const aiFiles = files.filter(drivesAIRound);
  const aiTotal = aiFiles.reduce((sum, file) => sum + fileMedianMs.get(file)!, 0);
  return {
    runs: runs.map(run => run.runId),
    criticalPath: {
      perRunSeconds: perRun.map(entry => seconds(entry.ms)),
      medianSeconds: seconds(median(perRun.map(entry => entry.ms))),
      slowestShardPerRun: perRun.map(entry => entry.shard),
    },
    allTests: { files: files.length, seconds: seconds(total) },
    aiTests: { files: aiFiles.length, seconds: seconds(aiTotal), share: total > 0 ? Math.round((aiTotal / total) * 1000) / 1000 : 0 },
    heaviest: [...fileMedianMs.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, heaviestCount)
      .map(([file, ms]) => ({ file, seconds: seconds(ms), ai: drivesAIRound(file) })),
  };
}

