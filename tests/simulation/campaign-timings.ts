/**
 * #1934 / #2444: wall-clock timing analysis for AI campaigns and local test runs.
 *
 * Design invariants (#2444):
 *  - Every median and tail estimate carries its `sampleCount`.
 *  - Queue wait (`queueWaitMs`) is always separated from active execution time (`activeTotalMs`).
 *  - Nested spans (`majorAI` + `world` + `otherGame` inside `gameRound`; `transform` inside `import`/`setup`) are
 *    never double-counted into parent totals.
 *  - Workload dimensions (`seed`, `roundRange`, unit/city counts) stay in timing artifacts, never in deterministic
 *    game/campaign artifacts.
 *  - Comparative budgets for targeted feedback vs full campaign/suite work are diagnostic targets only and are never
 *    asserted on in gameplay tests.
 */

export const MIN_LOCAL_BASELINE_RUNS = 3;

export interface TimingStats {
  /** Number of observations contributing to the median and tail estimates. */
  sampleCount: number;
  /** Nearest-rank percentiles over the observations, in milliseconds. */
  median: number;
  p95: number;
  max: number;
  total: number;
}

export interface WorkloadCountSummary {
  sampleCount: number;
  start: number;
  end: number;
  median: number;
  max: number;
}

export interface CampaignWorkloadDimensions {
  seed: string;
  mapSeed?: string;
  challenge?: string;
  mapSize?: string;
  roundRange: { start: number; end: number };
  rounds: number;
  units?: WorkloadCountSummary;
  cities?: WorkloadCountSummary;
}

export interface CampaignPhaseBreakdownMs {
  queueWaitMs: number;
  worldgenMs: number;
  snapshotRestoreMs: number;
  fixtureSetupMs: number;
  majorAIMs: number;
  worldMs: number;
  otherGameMs: number;
  fixtureChecksMs: number;
  observerMs: number;
  saveReloadMs: number;
  postLoopChecksMs: number;
  reportingMs: number;
  /** Exact sum of disjoint active phases (excludes queueWaitMs; never double-counts nested spans). */
  activeTotalMs: number;
  /** `queueWaitMs + activeTotalMs`. */
  totalWithQueueMs: number;
}

export interface CampaignTimingsInput {
  scenario: string;
  mapSeed?: string;
  challenge?: string;
  mapSize?: string;
  roundRange?: { start: number; end: number };
  elapsedMs: number;
  queueWaitMs?: number;
  worldgenMs?: number;
  snapshotRestoreMs?: number;
  fixtureSetupMs?: number;
  postLoopChecksMs?: number;
  reportingMs?: number;
  inGameInstrumentationActive?: boolean;
  roundDurationsMs: readonly number[];
  gameRoundDurationsMs: readonly number[];
  majorAIDurationsMs: readonly number[];
  worldDurationsMs: readonly number[];
  otherGameDurationsMs?: readonly number[];
  fixtureChecksDurationsMs?: readonly number[];
  observerDurationsMs?: readonly number[];
  saveReloadDurationsMs?: readonly number[];
  roundUnitCounts?: readonly number[];
  roundCityCounts?: readonly number[];
}

export interface ScenarioTimingSummary {
  scenario: string;
  rounds: number;
  elapsedMs: number;
  majorAI: TimingStats;
  world: TimingStats;
  otherGame: TimingStats;
  gameRound: TimingStats;
  fixtureChecks: TimingStats;
  observer: TimingStats;
  saveReload: TimingStats;
  fixtureRound: TimingStats;
  /** Share of fixture-round time spent outside the game round: the harness's own per-round checks. */
  harnessShare: number;
  /** Non-overlapping phase totals across setup, simulation, checks, observer, save/reload and reporting. */
  phases: CampaignPhaseBreakdownMs;
  workload: CampaignWorkloadDimensions;
  inGameInstrumentationActive: boolean;
}

export interface CampaignTimingSummary {
  /** Every round of every scenario pooled, so a longer campaign weighs more. */
  matrix: Omit<ScenarioTimingSummary, 'scenario' | 'workload'> & { scenarioCount: number };
  byScenario: ScenarioTimingSummary[];
}

const round1 = (value: number): number => Math.round(value * 10) / 10;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]!;
}

export function timingStats(values: readonly number[]): TimingStats {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    sampleCount: sorted.length,
    median: round1(percentile(sorted, 0.5)),
    p95: round1(percentile(sorted, 0.95)),
    max: round1(sorted.at(-1) ?? 0),
    total: round1(sorted.reduce((sum, value) => sum + value, 0)),
  };
}

export function summarizeWorkloadCounts(counts: readonly number[]): WorkloadCountSummary {
  if (counts.length === 0) {
    return { sampleCount: 0, start: 0, end: 0, median: 0, max: 0 };
  }
  const sorted = [...counts].sort((a, b) => a - b);
  return {
    sampleCount: counts.length,
    start: counts[0]!,
    end: counts[counts.length - 1]!,
    median: Math.round(percentile(sorted, 0.5)),
    max: sorted[sorted.length - 1]!,
  };
}

function validateSeriesLength(name: string, series: readonly number[], expected: number): void {
  if (series.length !== expected) {
    throw new Error(`campaign timings: ${name} has ${series.length} rounds, roundDurationsMs has ${expected}`);
  }
}

function sum(values: readonly number[]): number {
  return values.reduce((acc, value) => acc + value, 0);
}

function summarizeSeries(
  input: Omit<CampaignTimingsInput, 'scenario'>,
): Omit<ScenarioTimingSummary, 'scenario' | 'workload'> {
  const rounds = input.roundDurationsMs.length;
  validateSeriesLength('gameRoundDurationsMs', input.gameRoundDurationsMs, rounds);
  validateSeriesLength('majorAIDurationsMs', input.majorAIDurationsMs, rounds);
  validateSeriesLength('worldDurationsMs', input.worldDurationsMs, rounds);
  if (input.otherGameDurationsMs) validateSeriesLength('otherGameDurationsMs', input.otherGameDurationsMs, rounds);
  if (input.fixtureChecksDurationsMs) validateSeriesLength('fixtureChecksDurationsMs', input.fixtureChecksDurationsMs, rounds);
  if (input.observerDurationsMs) validateSeriesLength('observerDurationsMs', input.observerDurationsMs, rounds);
  if (input.saveReloadDurationsMs) validateSeriesLength('saveReloadDurationsMs', input.saveReloadDurationsMs, rounds);

  const otherGameSeries = input.otherGameDurationsMs ?? input.gameRoundDurationsMs.map(
    (gameMs, i) => Math.max(0, gameMs - input.majorAIDurationsMs[i]! - input.worldDurationsMs[i]!),
  );
  const fixtureChecksSeries = input.fixtureChecksDurationsMs ?? input.roundDurationsMs.map(
    (roundMs, i) => Math.max(0, roundMs - input.gameRoundDurationsMs[i]!),
  );
  const observerSeries = input.observerDurationsMs ?? Array.from({ length: rounds }, () => 0);
  const saveReloadSeries = input.saveReloadDurationsMs ?? Array.from({ length: rounds }, () => 0);

  const majorAI = timingStats(input.majorAIDurationsMs);
  const world = timingStats(input.worldDurationsMs);
  const otherGame = timingStats(otherGameSeries);
  const gameRound = timingStats(input.gameRoundDurationsMs);
  const fixtureChecks = timingStats(fixtureChecksSeries);
  const observer = timingStats(observerSeries);
  const saveReload = timingStats(saveReloadSeries);
  const fixtureRound = timingStats(input.roundDurationsMs);

  const queueWaitMs = round1(input.queueWaitMs ?? 0);
  const worldgenMs = round1(input.worldgenMs ?? 0);
  const snapshotRestoreMs = round1(input.snapshotRestoreMs ?? 0);
  const fixtureSetupMs = round1(input.fixtureSetupMs ?? 0);
  const postLoopChecksMs = round1(input.postLoopChecksMs ?? 0);
  const reportingMs = round1(input.reportingMs ?? 0);

  // Disjoint leaf phases: majorAI + world + otherGame partition gameRound, never added on top of gameRound.
  const activeTotalMs = round1(
    worldgenMs
    + snapshotRestoreMs
    + fixtureSetupMs
    + sum(input.majorAIDurationsMs)
    + sum(input.worldDurationsMs)
    + sum(otherGameSeries)
    + sum(fixtureChecksSeries)
    + sum(observerSeries)
    + sum(saveReloadSeries)
    + postLoopChecksMs
    + reportingMs,
  );

  return {
    rounds,
    elapsedMs: round1(input.elapsedMs),
    majorAI,
    world,
    otherGame,
    gameRound,
    fixtureChecks,
    observer,
    saveReload,
    fixtureRound,
    harnessShare: fixtureRound.total > 0 ? round3(1 - gameRound.total / fixtureRound.total) : 0,
    phases: {
      queueWaitMs,
      worldgenMs,
      snapshotRestoreMs,
      fixtureSetupMs,
      majorAIMs: majorAI.total,
      worldMs: world.total,
      otherGameMs: otherGame.total,
      fixtureChecksMs: fixtureChecks.total,
      observerMs: observer.total,
      saveReloadMs: saveReload.total,
      postLoopChecksMs,
      reportingMs,
      activeTotalMs,
      totalWithQueueMs: round1(queueWaitMs + activeTotalMs),
    },
    inGameInstrumentationActive: input.inGameInstrumentationActive ?? false,
  };
}

export function summarizeCampaignTimings(entries: readonly CampaignTimingsInput[]): CampaignTimingSummary {
  const byScenario: ScenarioTimingSummary[] = entries.map(entry => {
    const stats = summarizeSeries(entry);
    const rounds = entry.roundDurationsMs.length;
    const roundRange = entry.roundRange ?? (rounds > 0 ? { start: 1, end: rounds } : { start: 0, end: 0 });
    return {
      scenario: entry.scenario,
      ...stats,
      workload: {
        seed: entry.scenario,
        ...(entry.mapSeed ? { mapSeed: entry.mapSeed } : {}),
        ...(entry.challenge ? { challenge: entry.challenge } : {}),
        ...(entry.mapSize ? { mapSize: entry.mapSize } : {}),
        roundRange,
        rounds,
        ...(entry.roundUnitCounts ? { units: summarizeWorkloadCounts(entry.roundUnitCounts) } : {}),
        ...(entry.roundCityCounts ? { cities: summarizeWorkloadCounts(entry.roundCityCounts) } : {}),
      },
    };
  });

  const matrixStats = summarizeSeries({
    elapsedMs: entries.reduce((acc, entry) => acc + entry.elapsedMs, 0),
    queueWaitMs: entries.reduce((acc, entry) => acc + (entry.queueWaitMs ?? 0), 0),
    worldgenMs: entries.reduce((acc, entry) => acc + (entry.worldgenMs ?? 0), 0),
    snapshotRestoreMs: entries.reduce((acc, entry) => acc + (entry.snapshotRestoreMs ?? 0), 0),
    fixtureSetupMs: entries.reduce((acc, entry) => acc + (entry.fixtureSetupMs ?? 0), 0),
    postLoopChecksMs: entries.reduce((acc, entry) => acc + (entry.postLoopChecksMs ?? 0), 0),
    reportingMs: entries.reduce((acc, entry) => acc + (entry.reportingMs ?? 0), 0),
    inGameInstrumentationActive: entries.some(entry => entry.inGameInstrumentationActive),
    roundDurationsMs: entries.flatMap(entry => entry.roundDurationsMs),
    gameRoundDurationsMs: entries.flatMap(entry => entry.gameRoundDurationsMs),
    majorAIDurationsMs: entries.flatMap(entry => entry.majorAIDurationsMs),
    worldDurationsMs: entries.flatMap(entry => entry.worldDurationsMs),
    otherGameDurationsMs: entries.flatMap(entry =>
      entry.otherGameDurationsMs ?? entry.gameRoundDurationsMs.map(
        (gameMs, i) => Math.max(0, gameMs - entry.majorAIDurationsMs[i]! - entry.worldDurationsMs[i]!),
      )),
    fixtureChecksDurationsMs: entries.flatMap(entry =>
      entry.fixtureChecksDurationsMs ?? entry.roundDurationsMs.map(
        (roundMs, i) => Math.max(0, roundMs - entry.gameRoundDurationsMs[i]!),
      )),
    observerDurationsMs: entries.flatMap(entry =>
      entry.observerDurationsMs ?? Array.from({ length: entry.roundDurationsMs.length }, () => 0)),
    saveReloadDurationsMs: entries.flatMap(entry =>
      entry.saveReloadDurationsMs ?? Array.from({ length: entry.roundDurationsMs.length }, () => 0)),
  });

  return {
    matrix: { ...matrixStats, scenarioCount: entries.length },
    byScenario,
  };
}

export interface ParsedVitestTimings {
  durationMs: number;
  transformMs: number;
  setupMs: number;
  importMs: number;
  testsMs: number;
  environmentMs: number;
}

function parseDurationTokenMs(raw: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(raw.trim());
  if (!match) throw new Error(`vitest timing: unrecognized duration token "${raw}"`);
  const value = Number(match[1]);
  const unit = match[2];
  if (unit === 'ms') return value;
  if (unit === 's') return value * 1000;
  return value * 60_000;
}

/** Strip ANSI escape sequences so Vitest's coloured summary line parses cleanly. */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

/**
 * Parse Vitest's summary line, e.g.:
 *   `Duration  1.88s (transform 199ms, setup 91ms, import 146ms, tests 1.23s, environment 0ms)`
 * Returns the last matching duration block in `output`, or `null` when absent.
 */
export function parseVitestDurationLine(output: string): ParsedVitestTimings | null {
  const clean = stripAnsi(output);
  const pattern = /Duration\s+(\d+(?:\.\d+)?(?:ms|s|m))\s+\(([^)]+)\)/g;
  let lastMatch: RegExpExecArray | null = null;
  for (const match of clean.matchAll(pattern)) lastMatch = match;
  if (!lastMatch) return null;

  const durationMs = round1(parseDurationTokenMs(lastMatch[1]!));
  const details = lastMatch[2]!;
  const readMetric = (name: string): number => {
    const m = new RegExp(`\\b${name}\\s+(\\d+(?:\\.\\d+)?(?:ms|s|m))\\b`).exec(details);
    return m ? round1(parseDurationTokenMs(m[1]!)) : 0;
  };
  return {
    durationMs,
    transformMs: readMetric('transform'),
    setupMs: readMetric('setup'),
    importMs: readMetric('import'),
    testsMs: readMetric('tests'),
    environmentMs: readMetric('environment'),
  };
}

export interface DisjointRunnerBreakdownMs {
  queueWaitMs: number;
  /** Launcher, Node, Yarn, mise and Vitest CLI boot outside Vitest's own Duration timer. */
  processStartupMs: number;
  /** Non-overlapping Vitest import, transform, setup and teardown wall time (`vitestWallMs - activeTestsWallMs`). */
  vitestImportAndSetupWallMs: number;
  /** Non-overlapping test execution wall time (capped to `vitestWallMs` so multi-worker sums cannot exceed wall time). */
  activeTestsWallMs: number;
  /** Exact sum of active disjoint phases (`processStartupMs + vitestImportAndSetupWallMs + activeTestsWallMs`). */
  activeTotalMs: number;
  /** `queueWaitMs + activeTotalMs`. */
  totalWithQueueMs: number;
  /**
   * Nested Vitest sub-spans (informational only — NEVER added onto `activeTotalMs`).
   * `transformMs` executes inside `importMs` / `setupMs`; `workerSummedTestsMs` may exceed `activeTestsWallMs`
   * when multiple workers run concurrently.
   */
  nestedVitestSpans: {
    transformMs: number;
    setupMs: number;
    importMs: number;
    workerSummedTestsMs: number;
    environmentMs: number;
    importAndSetupExTransformMs: number;
  };
}

/**
 * Decompose one measured Vitest process invocation into strictly non-overlapping top-level wall spans.
 * Guarantees that nested `transform` inside `import` and multi-worker `tests` sums are never double-counted.
 */
export function decomposeVitestRunTimings(input: {
  totalWallMs: number;
  queueWaitMs?: number;
  vitest: ParsedVitestTimings;
}): DisjointRunnerBreakdownMs {
  const queueWaitMs = Math.max(0, input.queueWaitMs ?? 0);
  const activeProcessWallMs = Math.max(0, input.totalWallMs - queueWaitMs);
  const vitestWallMs = Math.min(activeProcessWallMs, Math.max(0, input.vitest.durationMs));
  const processStartupMs = Math.max(0, activeProcessWallMs - vitestWallMs);
  const activeTestsWallMs = Math.min(vitestWallMs, Math.max(0, input.vitest.testsMs));
  const vitestImportAndSetupWallMs = Math.max(0, vitestWallMs - activeTestsWallMs);
  const activeTotalMs = processStartupMs + vitestImportAndSetupWallMs + activeTestsWallMs;
  return {
    queueWaitMs: round1(queueWaitMs),
    processStartupMs: round1(processStartupMs),
    vitestImportAndSetupWallMs: round1(vitestImportAndSetupWallMs),
    activeTestsWallMs: round1(activeTestsWallMs),
    activeTotalMs: round1(activeTotalMs),
    totalWithQueueMs: round1(queueWaitMs + activeTotalMs),
    nestedVitestSpans: {
      transformMs: round1(input.vitest.transformMs),
      setupMs: round1(input.vitest.setupMs),
      importMs: round1(input.vitest.importMs),
      workerSummedTestsMs: round1(input.vitest.testsMs),
      environmentMs: round1(input.vitest.environmentMs),
      importAndSetupExTransformMs: round1(Math.max(0, input.vitest.importMs + input.vitest.setupMs - input.vitest.transformMs)),
    },
  };
}

export interface RunEnvironmentDescriptor {
  sourceRevision: string;
  dirtyTree: boolean;
  nodeVersion: string;
  workerConfig: string;
  cacheState: 'cold' | 'warm';
  cpuCount: number;
  loadAvg1m: number;
  loadAvg5m: number;
}

export interface ComparableRunSample {
  environment: RunEnvironmentDescriptor;
  breakdown: DisjointRunnerBreakdownMs;
}

export interface ComparableRunsSummary {
  sampleCount: number;
  meetsMinimumRuns: boolean;
  comparable: boolean;
  comparabilityMismatches: string[];
  queueWaitMs: TimingStats;
  processStartupMs: TimingStats;
  vitestImportAndSetupWallMs: TimingStats;
  activeTestsWallMs: TimingStats;
  activeTotalMs: TimingStats;
  totalWithQueueMs: TimingStats;
}

/**
 * Summarize at least three comparable local runs with medians, tails and sample counts, keeping queue wait separate.
 */
export function summarizeComparableRuns(runs: readonly ComparableRunSample[]): ComparableRunsSummary {
  const mismatches: string[] = [];
  if (runs.length > 1) {
    const first = runs[0]!.environment;
    for (let i = 1; i < runs.length; i += 1) {
      const env = runs[i]!.environment;
      if (env.sourceRevision !== first.sourceRevision) mismatches.push(`run ${i + 1}: sourceRevision differs`);
      if (env.dirtyTree !== first.dirtyTree) mismatches.push(`run ${i + 1}: dirtyTree differs`);
      if (env.nodeVersion !== first.nodeVersion) mismatches.push(`run ${i + 1}: nodeVersion differs`);
      if (env.workerConfig !== first.workerConfig) mismatches.push(`run ${i + 1}: workerConfig differs`);
      if (env.cacheState !== first.cacheState) mismatches.push(`run ${i + 1}: cacheState differs`);
    }
  }
  return {
    sampleCount: runs.length,
    meetsMinimumRuns: runs.length >= MIN_LOCAL_BASELINE_RUNS,
    comparable: mismatches.length === 0,
    comparabilityMismatches: mismatches,
    queueWaitMs: timingStats(runs.map(r => r.breakdown.queueWaitMs)),
    processStartupMs: timingStats(runs.map(r => r.breakdown.processStartupMs)),
    vitestImportAndSetupWallMs: timingStats(runs.map(r => r.breakdown.vitestImportAndSetupWallMs)),
    activeTestsWallMs: timingStats(runs.map(r => r.breakdown.activeTestsWallMs)),
    activeTotalMs: timingStats(runs.map(r => r.breakdown.activeTotalMs)),
    totalWithQueueMs: timingStats(runs.map(r => r.breakdown.totalWithQueueMs)),
  };
}

export interface ComparativeTimingBudget {
  category: 'targeted-feedback' | 'full-workload';
  targetId: string;
  targetSeconds: number;
  referenceDescription: string;
  /** Diagnostic budget only: never asserted in gameplay or CI gate tests. */
  enforcedInGameplayTests: false;
}

/**
 * #2444 comparative budgets: targeted feedback and full workload are tracked separately so a faster targeted probe
 * is never confused with a full campaign or CI shard pass, and no machine-dependent assertion enters gameplay tests.
 */
export const AI_COMPARATIVE_TIMING_BUDGETS: readonly ComparativeTimingBudget[] = [
  {
    category: 'targeted-feedback',
    targetId: 'ai-fast-warm',
    targetSeconds: 15,
    referenceDescription: 'Warm Layer 1 invariants + Layer 2 MicroBoard puzzles (2x1-worker Vitest, cached transforms)',
    enforcedInGameplayTests: false,
  },
  {
    category: 'targeted-feedback',
    targetId: 'ai-playability-warm',
    targetSeconds: 15,
    referenceDescription: 'Warm focused AI playability regression (tests/simulation/ai-playability.test.ts)',
    enforcedInGameplayTests: false,
  },
  {
    category: 'targeted-feedback',
    targetId: 'campaign-window-replay-warm',
    targetSeconds: 22,
    referenceDescription: '#2443 / #2445 target: 3x5-round early/mid/late windows including startup, restore and checks (>=10x faster than a 300-round campaign on the same host)',
    enforcedInGameplayTests: false,
  },
  {
    category: 'full-workload',
    targetId: 'single-full-seed-300r',
    targetSeconds: 240,
    referenceDescription: 'Uninterrupted 300-round single-seed campaign on one worker (measured separately from targeted feedback)',
    enforcedInGameplayTests: false,
  },
  {
    category: 'full-workload',
    targetId: 'ci-critical-path-5-shards',
    targetSeconds: 240,
    referenceDescription: 'Median slowest shard across at least three successful main CI runs with all five shards',
    enforcedInGameplayTests: false,
  },
];

