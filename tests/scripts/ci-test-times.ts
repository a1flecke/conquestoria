import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, resolve, sep } from 'node:path';

/**
 * #1934 / #2444: test-time baselines from CI's own evidence.
 *
 * Every CI shard job uploads `test-suite-shard-<x>-evidence`, holding the Vitest JSON reporter output
 * (`vitest-results/<shard>.json`: each file's start and end time) and the test step's elapsed time
 * (`ci-timing/<shard>.json`). From at least three main runs with all five shards, this module derives:
 *
 *  - the **CI critical path**: per run, the slowest shard's test step; then the median over runs;
 *  - **per-shard wall vs worker time**: merged non-overlapping file intervals vs summed worker time and startup overhead;
 *  - **per-directory totals**: each test area's summed per-file medians and share of total test work;
 *  - **per-file test time**: each file's median duration over runs;
 *  - **historic AI classifier & limitations**: retained for continuity alongside a code-aware audit classifier so
 *    string-only mentions and setup-only fixture imports are visible without ever reporting reclassification as a saving.
 *
 * CI hardware varies run to run, so take at least three runs with all five shards and compare medians, never one run.
 */

export const REQUIRED_CI_SHARDS = [
  'test-suite-shard-a',
  'test-suite-shard-b',
  'test-suite-shard-c',
  'test-suite-shard-d',
  'test-suite-shard-corpus',
] as const;

export const MIN_CI_COMPARISON_RUNS = 3;

export const HISTORIC_CLASSIFIER_NAME = 'historic-regex-v1';

export const HISTORIC_CLASSIFIER_LIMITATIONS: readonly string[] = [
  'Regex text matching counts string literals and comments (for example, source strings mentioning @/engine/ai/ in tests/application/architecture-boundaries.test.ts).',
  'Transitive fixture imports count setup-only callers (for example, initializeScenario from ai-playability-fixture in tests/domain/world/start-viability.queries.test.ts) alongside full AI round drivers.',
  'Summed per-file medians measure parallel worker time, not wall time; use criticalPath (slowest shard) and merged per-shard wall spans for wall-clock comparisons.',
  'Reclassifying files lowers the classified total without reducing total test work or CI critical path.',
];

/** Entry points that play an AI or world round: major civs, city-states, barbarians, pirates. */
const AI_ROUND_PATTERN = new RegExp([
  'processNonHumanMajorRound', 'runAICampaign', 'ai-playability-fixture', 'processPreparedAITurn',
  'runCompletedRound', String.raw`processTurn\b`, `from '@/engine/ai/`,
].join('|'));

/** Runtime entry points checked in comment- and string-stripped code by the strict classifier. */
const STRICT_AI_CODE_PATTERN = new RegExp([
  String.raw`\bprocessNonHumanMajorRound\b`,
  String.raw`\brunAICampaign\b`,
  String.raw`\bprocessPreparedAITurn\b`,
  String.raw`\brunCompletedRound\b`,
  String.raw`\bprocessTurn\b`,
].join('|'));

/** Symbols exported by ai-playability-fixture that set up or inspect state without driving an AI round. */
const FIXTURE_SETUP_ONLY_EXPORTS = new Set([
  'initializeScenario',
  'assertMissionAircraftBased',
  'assertPlainSaveData',
  'isWriteToFrozenState',
  'clearPlayOnVictory',
  'withLivingHotSeat',
  'withLivingObserverSeat',
]);

const RELATIVE_IMPORT = /from '(\.{1,2}\/[^']+)'/g;

export interface TimeInterval {
  startMs: number;
  endMs: number;
}

export interface MergedIntervalStats {
  /** Wall-clock duration covered by at least one interval (overlapping/nested intervals counted once). */
  unionMs: number;
  /** Naive sum of every interval's duration (worker-time when intervals run in parallel). */
  summedMs: number;
  /** Amount of overlapped/nested time that naive summation double-counts (`summedMs - unionMs`). */
  overlapMs: number;
  intervalCount: number;
}

/**
 * Merge overlapping or nested intervals so concurrent or nested spans are never double-counted as wall time.
 */
export function mergeTimeIntervals(intervals: readonly TimeInterval[]): MergedIntervalStats {
  if (intervals.length === 0) {
    return { unionMs: 0, summedMs: 0, overlapMs: 0, intervalCount: 0 };
  }
  let summedMs = 0;
  const sorted = intervals.map(interval => {
    if (!Number.isFinite(interval.startMs) || !Number.isFinite(interval.endMs) || interval.endMs < interval.startMs) {
      throw new Error(`ci timings: interval [${interval.startMs}, ${interval.endMs}] must be finite and nondecreasing`);
    }
    summedMs += interval.endMs - interval.startMs;
    return interval;
  }).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  let unionMs = 0;
  let currentStart = sorted[0]!.startMs;
  let currentEnd = sorted[0]!.endMs;
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]!;
    if (next.startMs <= currentEnd) {
      if (next.endMs > currentEnd) currentEnd = next.endMs;
    } else {
      unionMs += currentEnd - currentStart;
      currentStart = next.startMs;
      currentEnd = next.endMs;
    }
  }
  unionMs += currentEnd - currentStart;
  return {
    unionMs,
    summedMs,
    overlapMs: Math.max(0, summedMs - unionMs),
    intervalCount: intervals.length,
  };
}

interface ParsedImport {
  spec: string;
  clause: string;
  isTypeOnly: boolean;
}

/**
 * Single-pass scanner that strips comments and string literal bodies while preserving real ES import/export
 * statements outside strings and comments.
 */
function scanTypeScriptSource(source: string): { codeWithoutStringsOrComments: string; imports: ParsedImport[] } {
  const codeChars: string[] = [];
  const codeWithStringsChars: string[] = [];
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') {
        codeChars.push(' ');
        codeWithStringsChars.push(' ');
        i += 1;
      }
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      codeChars.push(' ', ' ');
      codeWithStringsChars.push(' ', ' ');
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        const c = source[i] === '\n' ? '\n' : ' ';
        codeChars.push(c);
        codeWithStringsChars.push(c);
        i += 1;
      }
      if (i < len) {
        codeChars.push(' ', ' ');
        codeWithStringsChars.push(' ', ' ');
        i += 2;
      }
      continue;
    }
    // Single- or double-quoted string literal
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      codeChars.push(quote);
      codeWithStringsChars.push(quote);
      i += 1;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < len) {
          codeChars.push(' ', ' ');
          codeWithStringsChars.push(source[i]!, source[i + 1]!);
          i += 2;
          continue;
        }
        const c = source[i]!;
        codeChars.push(c === '\n' ? '\n' : ' ');
        codeWithStringsChars.push(c);
        i += 1;
      }
      if (i < len) {
        codeChars.push(quote);
        codeWithStringsChars.push(quote);
        i += 1;
      }
      continue;
    }
    // Template literal
    if (ch === '`') {
      codeChars.push('`');
      codeWithStringsChars.push('`');
      i += 1;
      while (i < len && source[i] !== '`') {
        if (source[i] === '\\' && i + 1 < len) {
          codeChars.push(' ', ' ');
          codeWithStringsChars.push(source[i]!, source[i + 1]!);
          i += 2;
          continue;
        }
        const c = source[i]!;
        codeChars.push(c === '\n' ? '\n' : ' ');
        codeWithStringsChars.push(c);
        i += 1;
      }
      if (i < len) {
        codeChars.push('`');
        codeWithStringsChars.push('`');
        i += 1;
      }
      continue;
    }

    codeChars.push(ch);
    codeWithStringsChars.push(ch);
    i += 1;
  }

  const codeWithoutStringsOrComments = codeChars.join('');
  const commentFree = codeWithStringsChars.join('');
  const imports: ParsedImport[] = [];
  // Match real top-level import/export-from statements by checking positions where `import`/`export` exists in
  // `codeWithoutStringsOrComments` (so strings containing `import ... from '...'` are never matched).
  const importStmtPattern = /(^|\n)\s*(import|export)\s+(type\s+)?([\s\S]*?)\bfrom\s*(['"])([^'"]+)\5/g;
  for (const match of commentFree.matchAll(importStmtPattern)) {
    const startOffset = match.index ?? 0;
    const keywordOffset = startOffset + match[0].indexOf(match[2]!);
    if (codeWithoutStringsOrComments.slice(keywordOffset, keywordOffset + match[2]!.length) !== match[2]) {
      continue;
    }
    const isTypeOnly = Boolean(match[3]);
    const clause = (match[4] ?? '').trim();
    const spec = match[6]!;
    imports.push({ spec, clause, isTypeOnly });
  }
  return { codeWithoutStringsOrComments, imports };
}

function namedRuntimeImports(clause: string): string[] | null {
  // Namespace or default imports may access any runtime export.
  if (clause.includes('* as')) return null;
  const braceMatch = /\{([\s\S]*)\}/.exec(clause);
  if (!braceMatch) return null;
  const beforeBrace = clause.slice(0, braceMatch.index).trim();
  if (beforeBrace.length > 0 && beforeBrace !== 'type') return null;
  const names: string[] = [];
  for (const rawItem of braceMatch[1]!.split(',')) {
    const item = rawItem.trim();
    if (!item) continue;
    if (/^type\s+/.test(item)) continue;
    const imported = item.split(/\s+as\s+/)[0]!.trim();
    if (imported) names.push(imported);
  }
  return names;
}

function isSetupOnlyFixtureImport(entry: ParsedImport): boolean {
  if (entry.isTypeOnly) return true;
  const runtimeNames = namedRuntimeImports(entry.clause);
  if (runtimeNames === null) return false;
  return runtimeNames.every(name => FIXTURE_SETUP_ONLY_EXPORTS.has(name));
}

function isPlayabilityFixtureSpecifier(spec: string): boolean {
  return /(?:^|\/)ai-playability-fixture(?:\.ts)?$/.test(spec);
}

function resolveRelativeTestImport(testsRoot: string, fromFile: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  for (const candidate of [`${spec}.ts`, `${spec}.tsx`, join(spec, 'index.ts'), spec]) {
    const path = normalize(join(dirname(fromFile), candidate));
    if (path.startsWith(testsRoot + sep) && existsSync(path) && statSync(path).isFile()) return path;
  }
  return null;
}

/**
 * Historic #1934 classifier (retained for continuity): a test file drives the AI if it, or any test helper it imports
 * (followed transitively through relative imports under `tests/`), matches `AI_ROUND_PATTERN` in its raw text.
 */
export function createAIRoundClassifier(repoRoot: string) {
  const testsRoot = resolve(repoRoot, 'tests');
  const memo = new Map<string, boolean>();
  const visit = (path: string, onStack: Set<string>): boolean => {
    const known = memo.get(path);
    if (known !== undefined) return known;
    if (onStack.has(path)) return false;
    onStack.add(path);
    const text = readFileSync(path, 'utf8');
    let drives = AI_ROUND_PATTERN.test(text);
    for (const match of drives ? [] : text.matchAll(RELATIVE_IMPORT)) {
      const target = resolveRelativeTestImport(testsRoot, path, match[1]!);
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

export type AIRoundClassificationReason =
  | 'drives-ai-round'
  | 'string-or-comment-only'
  | 'setup-only-fixture-import'
  | 'none';

export interface AIRoundClassificationAudit {
  drivesAIRound: boolean;
  historicMatch: boolean;
  reason: AIRoundClassificationReason;
}

/**
 * Code-aware classifier (#2444): ignores string literals and comments, inspects real ES imports, and distinguishes
 * setup-only imports from `ai-playability-fixture` (`initializeScenario`) from actual AI/world round drivers.
 */
export function createStrictAIRoundClassifier(repoRoot: string): (testFile: string) => boolean {
  const audit = createAIRoundAuditClassifier(repoRoot);
  return (testFile: string) => audit(testFile).drivesAIRound;
}

export function createAIRoundAuditClassifier(repoRoot: string): (testFile: string) => AIRoundClassificationAudit {
  const testsRoot = resolve(repoRoot, 'tests');
  const historic = createAIRoundClassifier(repoRoot);
  const strictMemo = new Map<string, { drives: boolean; sawSetupOnlyFixture: boolean }>();

  const visitStrict = (path: string, onStack: Set<string>): { drives: boolean; sawSetupOnlyFixture: boolean } => {
    const known = strictMemo.get(path);
    if (known !== undefined) return known;
    if (onStack.has(path)) return { drives: false, sawSetupOnlyFixture: false };
    onStack.add(path);

    const text = readFileSync(path, 'utf8');
    const { codeWithoutStringsOrComments, imports } = scanTypeScriptSource(text);
    let drives = STRICT_AI_CODE_PATTERN.test(codeWithoutStringsOrComments);
    let sawSetupOnlyFixture = false;

    if (!drives) {
      for (const entry of imports) {
        if (!entry.isTypeOnly && entry.spec.startsWith('@/engine/ai/')) {
          drives = true;
          break;
        }
        if (isPlayabilityFixtureSpecifier(entry.spec)) {
          if (isSetupOnlyFixtureImport(entry)) {
            sawSetupOnlyFixture = true;
            continue;
          }
          drives = true;
          break;
        }
        if (entry.isTypeOnly) continue;
        const target = resolveRelativeTestImport(testsRoot, path, entry.spec);
        if (target) {
          const child = visitStrict(target, onStack);
          if (child.sawSetupOnlyFixture) sawSetupOnlyFixture = true;
          if (child.drives) {
            drives = true;
            break;
          }
        }
      }
    }

    onStack.delete(path);
    const result = { drives, sawSetupOnlyFixture };
    strictMemo.set(path, result);
    return result;
  };

  return (testFile: string): AIRoundClassificationAudit => {
    const path = resolve(repoRoot, testFile);
    if (!existsSync(path)) {
      return { drivesAIRound: false, historicMatch: false, reason: 'none' };
    }
    const historicMatch = historic(testFile);
    const strict = visitStrict(path, new Set());
    if (strict.drives) {
      return { drivesAIRound: true, historicMatch, reason: 'drives-ai-round' };
    }
    if (!historicMatch) {
      return { drivesAIRound: false, historicMatch: false, reason: 'none' };
    }
    return {
      drivesAIRound: false,
      historicMatch: true,
      reason: strict.sawSetupOnlyFixture ? 'setup-only-fixture-import' : 'string-or-comment-only',
    };
  };
}

export interface CIShardRunDetail {
  shard: string;
  commit?: string;
  elapsedMs: number;
  startedAtEpochMs?: number;
  completedAtEpochMs?: number;
  fileCount: number;
  /** Merged union wall-clock duration across all test files in this shard (no overlap double-counting). */
  mergedFileWallMs: number;
  /** Naive sum of per-file durations across workers in this shard. */
  summedFileMs: number;
  /** Overlapping concurrent worker time (`summedFileMs - mergedFileWallMs`). */
  overlapMs: number;
  /** Shard step time outside test-file execution (`max(0, elapsedMs - mergedFileWallMs)`). */
  startupAndOverheadMs: number;
}

export interface CIRunEvidence {
  runId: string;
  commit?: string;
  /** Test step elapsed time per shard, in milliseconds. */
  shardElapsedMs: Record<string, number>;
  /** Duration per test file (repository-relative), in milliseconds. */
  fileMs: Record<string, number>;
  /** Optional per-shard breakdown separating merged wall time, worker overlap and startup/overhead. */
  shardDetails?: Record<string, CIShardRunDetail>;
}

interface VitestReport { testResults: Array<{ name: string; startTime: number; endTime: number }> }

interface CITimingFile {
  commit?: string;
  startedAtEpochMs?: number;
  completedAtEpochMs?: number;
  elapsedMs: number;
}

/** Reads one run's downloaded shard evidence (`gh run download <id> -p 'test-suite-shard-*-evidence'`). */
export function readCIRunEvidence(runId: string, dir: string): CIRunEvidence {
  const shardElapsedMs: Record<string, number> = {};
  const fileMs: Record<string, number> = {};
  const shardDetails: Record<string, CIShardRunDetail> = {};
  let runCommit: string | undefined;

  for (const evidence of readdirSync(dir).filter(name => name.endsWith('-evidence')).sort()) {
    const shard = evidence.slice(0, -'-evidence'.length);
    const timing = JSON.parse(readFileSync(join(dir, evidence, 'ci-timing', `${shard}.json`), 'utf8')) as CITimingFile;
    shardElapsedMs[shard] = timing.elapsedMs;
    if (timing.commit && !runCommit) runCommit = timing.commit;

    const report = JSON.parse(readFileSync(join(dir, evidence, 'vitest-results', `${shard}.json`), 'utf8')) as
      VitestReport;
    const intervals: TimeInterval[] = [];
    for (const result of report.testResults) {
      const at = result.name.lastIndexOf('/tests/');
      if (at < 0) throw new Error(`ci evidence: ${result.name} is not under tests/`);
      fileMs[result.name.slice(at + 1)] = result.endTime - result.startTime;
      intervals.push({ startMs: result.startTime, endMs: result.endTime });
    }
    const merged = mergeTimeIntervals(intervals);
    shardDetails[shard] = {
      shard,
      ...(timing.commit ? { commit: timing.commit } : {}),
      elapsedMs: timing.elapsedMs,
      ...(timing.startedAtEpochMs !== undefined ? { startedAtEpochMs: timing.startedAtEpochMs } : {}),
      ...(timing.completedAtEpochMs !== undefined ? { completedAtEpochMs: timing.completedAtEpochMs } : {}),
      fileCount: intervals.length,
      mergedFileWallMs: merged.unionMs,
      summedFileMs: merged.summedMs,
      overlapMs: merged.overlapMs,
      startupAndOverheadMs: Math.max(0, timing.elapsedMs - merged.unionMs),
    };
  }
  if (Object.keys(shardElapsedMs).length === 0) throw new Error(`ci evidence: no shard evidence in ${dir}`);
  return {
    runId,
    ...(runCommit ? { commit: runCommit } : {}),
    shardElapsedMs,
    fileMs,
    shardDetails,
  };
}

/**
 * Validates that a CI comparison set has at least three runs and that every run contains all five required shards.
 */
export function validateCIRunsForComparison(
  runs: readonly CIRunEvidence[],
  requiredShards: readonly string[] = REQUIRED_CI_SHARDS,
): void {
  if (runs.length < MIN_CI_COMPARISON_RUNS) {
    throw new Error(`ci test times: need at least ${MIN_CI_COMPARISON_RUNS} runs for comparison, got ${runs.length}`);
  }
  for (const run of runs) {
    const missing = requiredShards.filter(shard => run.shardElapsedMs[shard] === undefined);
    if (missing.length > 0) {
      throw new Error(`ci test times: run ${run.runId} is missing required shard(s): ${missing.join(', ')}`);
    }
  }
}

export interface CIDirectorySummary {
  directory: string;
  files: number;
  seconds: number;
  share: number;
}

export interface CIShardSummary {
  shard: string;
  sampleCount: number;
  medianElapsedSeconds: number;
  medianMergedFileWallSeconds: number | null;
  medianSummedFileSeconds: number | null;
  medianStartupAndOverheadSeconds: number | null;
}

export interface HistoricClassifierAudit {
  strictFiles: number;
  strictSeconds: number;
  strictShare: number;
  reclassifiedFiles: number;
  reclassifiedSeconds: number;
  falsePositives: Array<{
    file: string;
    seconds: number;
    reason: 'string-or-comment-only' | 'setup-only-fixture-import';
  }>;
}

export interface HistoricClassifierReport {
  name: string;
  files: number;
  seconds: number;
  share: number;
  limitations: readonly string[];
  audit?: HistoricClassifierAudit;
}

export interface CITestTimeSummary {
  runs: string[];
  sampleCount: number;
  completeRequiredShards: boolean;
  missingShardsByRun: Record<string, string[]>;
  /** Per run, the slowest shard's test step (seconds), and the median of those. */
  criticalPath: { perRunSeconds: number[]; medianSeconds: number; slowestShardPerRun: string[] };
  /** Per-shard medians across runs, separating wall span from worker-summed file time when details are present. */
  shards: CIShardSummary[];
  /** Median per file over runs, summed (seconds). Files run in parallel, so this is test time, not wall time. */
  allTests: { files: number; seconds: number };
  /** Summed medians by test directory, independent of classifier heuristics. */
  byDirectory: CIDirectorySummary[];
  aiTests: { files: number; seconds: number; share: number };
  /** Historic classifier output with explicit limitations and optional strict audit. */
  historicClassifier: HistoricClassifierReport;
  /** The heaviest files, median seconds, with whether each drives an AI round. */
  heaviest: Array<{ file: string; seconds: number; ai: boolean }>;
}

export interface SummarizeCITestTimesOptions {
  classifierName?: string;
  auditClassifier?: (file: string) => AIRoundClassificationAudit;
  requiredShards?: readonly string[];
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const seconds = (ms: number): number => Math.round(ms / 100) / 10;
const round1 = (value: number): number => Math.round(value * 10) / 10;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

function testDirectoryBucket(file: string): string {
  const parts = file.split('/');
  if (parts.length <= 2) return parts[0] ?? 'tests';
  if (parts[1] === 'engine' && parts[2] === 'ai') return 'tests/engine/ai';
  if (parts[1] === 'simulation' && parts[2] === 'long-horizon') return 'tests/simulation/long-horizon';
  return `${parts[0]}/${parts[1]}`;
}

export function summarizeCITestTimes(
  runs: readonly CIRunEvidence[],
  drivesAIRound: (file: string) => boolean,
  heaviestCount = 15,
  options: SummarizeCITestTimesOptions = {},
): CITestTimeSummary {
  if (runs.length === 0) throw new Error('ci test times: no runs');
  const requiredShards = options.requiredShards ?? REQUIRED_CI_SHARDS;
  const missingShardsByRun: Record<string, string[]> = {};
  for (const run of runs) {
    const missing = requiredShards.filter(shard => run.shardElapsedMs[shard] === undefined);
    if (missing.length > 0) missingShardsByRun[run.runId] = missing;
  }

  const perRun = runs.map(run => {
    const [shard, ms] = Object.entries(run.shardElapsedMs).sort((a, b) => b[1] - a[1])[0]!;
    return { shard, ms };
  });

  const shardNames = [...new Set(runs.flatMap(run => Object.keys(run.shardElapsedMs)))].sort();
  const shards: CIShardSummary[] = shardNames.map(shard => {
    const elapsed = runs
      .map(run => run.shardElapsedMs[shard])
      .filter((ms): ms is number => ms !== undefined);
    const details = runs
      .map(run => run.shardDetails?.[shard])
      .filter((detail): detail is CIShardRunDetail => detail !== undefined);
    return {
      shard,
      sampleCount: elapsed.length,
      medianElapsedSeconds: seconds(median(elapsed)),
      medianMergedFileWallSeconds: details.length > 0 ? seconds(median(details.map(d => d.mergedFileWallMs))) : null,
      medianSummedFileSeconds: details.length > 0 ? seconds(median(details.map(d => d.summedFileMs))) : null,
      medianStartupAndOverheadSeconds: details.length > 0
        ? seconds(median(details.map(d => d.startupAndOverheadMs)))
        : null,
    };
  });

  const files = [...new Set(runs.flatMap(run => Object.keys(run.fileMs)))].sort();
  const fileMedianMs = new Map(files.map(file => [
    file,
    median(runs.map(run => run.fileMs[file]).filter((ms): ms is number => ms !== undefined)),
  ]));
  const total = [...fileMedianMs.values()].reduce((sum, ms) => sum + ms, 0);

  const dirBuckets = new Map<string, { files: number; ms: number }>();
  for (const [file, ms] of fileMedianMs) {
    const dir = testDirectoryBucket(file);
    const bucket = dirBuckets.get(dir) ?? { files: 0, ms: 0 };
    bucket.files += 1;
    bucket.ms += ms;
    dirBuckets.set(dir, bucket);
  }
  const byDirectory: CIDirectorySummary[] = [...dirBuckets.entries()]
    .map(([directory, bucket]) => ({
      directory,
      files: bucket.files,
      seconds: seconds(bucket.ms),
      share: total > 0 ? round3(bucket.ms / total) : 0,
    }))
    .sort((a, b) => b.seconds - a.seconds || a.directory.localeCompare(b.directory));

  const aiFiles = files.filter(drivesAIRound);
  const aiTotal = aiFiles.reduce((sum, file) => sum + fileMedianMs.get(file)!, 0);
  const aiShare = total > 0 ? round3(aiTotal / total) : 0;

  let audit: HistoricClassifierAudit | undefined;
  if (options.auditClassifier) {
    const strictFiles: string[] = [];
    const falsePositives: HistoricClassifierAudit['falsePositives'] = [];
    for (const file of files) {
      const check = options.auditClassifier(file);
      if (check.drivesAIRound) {
        strictFiles.push(file);
      } else if (check.historicMatch && (check.reason === 'string-or-comment-only' || check.reason === 'setup-only-fixture-import')) {
        falsePositives.push({ file, seconds: seconds(fileMedianMs.get(file)!), reason: check.reason });
      }
    }
    const strictTotal = strictFiles.reduce((sum, file) => sum + fileMedianMs.get(file)!, 0);
    falsePositives.sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file));
    audit = {
      strictFiles: strictFiles.length,
      strictSeconds: seconds(strictTotal),
      strictShare: total > 0 ? round3(strictTotal / total) : 0,
      reclassifiedFiles: falsePositives.length,
      reclassifiedSeconds: seconds(Math.max(0, aiTotal - strictTotal)),
      falsePositives,
    };
  }

  return {
    runs: runs.map(run => run.runId),
    sampleCount: runs.length,
    completeRequiredShards: Object.keys(missingShardsByRun).length === 0,
    missingShardsByRun,
    criticalPath: {
      perRunSeconds: perRun.map(entry => seconds(entry.ms)),
      medianSeconds: seconds(median(perRun.map(entry => entry.ms))),
      slowestShardPerRun: perRun.map(entry => entry.shard),
    },
    shards,
    allTests: { files: files.length, seconds: seconds(total) },
    byDirectory,
    aiTests: { files: aiFiles.length, seconds: seconds(aiTotal), share: aiShare },
    historicClassifier: {
      name: options.classifierName ?? HISTORIC_CLASSIFIER_NAME,
      files: aiFiles.length,
      seconds: seconds(aiTotal),
      share: aiShare,
      limitations: HISTORIC_CLASSIFIER_LIMITATIONS,
      ...(audit ? { audit } : {}),
    },
    heaviest: [...fileMedianMs.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, heaviestCount)
      .map(([file, ms]) => ({ file, seconds: seconds(ms), ai: drivesAIRound(file) })),
  };
}

export interface CITestTimeComparison {
  baselineRuns: number;
  candidateRuns: number;
  classifierChanged: boolean;
  criticalPathDeltaSeconds: number;
  allTestsDeltaSeconds: number;
  classifiedAIDeltaSeconds: number;
  /** Real critical-path saving (positive = faster). Never derived from a lower classification count. */
  reportedCriticalPathSavingSeconds: number;
  /** Real total test-work saving across all files (positive = faster). Never derived from a lower classification count. */
  reportedTotalWorkSavingSeconds: number;
  /** True when classified AI time fell without any reduction in total test time or critical path. */
  reclassificationOnly: boolean;
}

/**
 * Compare two CI test-time summaries while guaranteeing that lowering the AI classification count alone can never be
 * reported as a wall-clock or total-work time saving (#2444).
 */
export function compareCITestTimeSummaries(
  baseline: CITestTimeSummary,
  candidate: CITestTimeSummary,
): CITestTimeComparison {
  const criticalPathDeltaSeconds = round1(candidate.criticalPath.medianSeconds - baseline.criticalPath.medianSeconds);
  const allTestsDeltaSeconds = round1(candidate.allTests.seconds - baseline.allTests.seconds);
  const classifiedAIDeltaSeconds = round1(candidate.aiTests.seconds - baseline.aiTests.seconds);
  const reportedCriticalPathSavingSeconds = round1(Math.max(0, -criticalPathDeltaSeconds));
  const reportedTotalWorkSavingSeconds = round1(Math.max(0, -allTestsDeltaSeconds));
  return {
    baselineRuns: baseline.sampleCount,
    candidateRuns: candidate.sampleCount,
    classifierChanged: baseline.historicClassifier.name !== candidate.historicClassifier.name,
    criticalPathDeltaSeconds,
    allTestsDeltaSeconds,
    classifiedAIDeltaSeconds,
    reportedCriticalPathSavingSeconds,
    reportedTotalWorkSavingSeconds,
    reclassificationOnly:
      classifiedAIDeltaSeconds < 0
      && reportedTotalWorkSavingSeconds === 0
      && reportedCriticalPathSavingSeconds === 0,
  };
}


