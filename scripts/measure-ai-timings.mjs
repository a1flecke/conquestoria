#!/usr/bin/env node
/**
 * #2444: reproducible local timing harness for AI test workloads.
 *
 * Measures cold and warm local baselines over >= 3 comparable runs for:
 *  - `ai-fast`      (Layer 1 invariants + Layer 2 MicroBoard puzzles, 2 x 1-worker Vitest in parallel)
 *  - `playability`  (`tests/simulation/ai-playability.test.ts`, 1 worker)
 *  - `single-seed`  (one full long-horizon seed campaign, default `lh-explorer-small`, 1 worker)
 *
 * Separates queue wait (`HVL_WAIT_LOG_FILE`), outer process startup, Vitest import/setup wall time
 * (never double-counting `transform` inside `import`), active test execution, and (for `single-seed`)
 * worldgen/restore, fixture setup, major AI, world turn, other game work, fixture checks, observer,
 * save/reload, post-loop checks and reporting time alongside workload dimensions (seed, round range,
 * unit/city counts).
 *
 * Usage:
 *   ./scripts/measure-ai-timings.sh [--target ai-fast|playability|single-seed|all]
 *                                   [--cache cold|warm|both]
 *                                   [--runs 3]
 *                                   [--seed lh-explorer-small]
 *                                   [--output .verification/ai-timing-baselines.json]
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, freemem, loadavg, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const VITEST_CACHE_DIR = resolve(ROOT, '.vite/vitest');

function argument(flag, fallback) {
  const index = process.argv.indexOf(flag);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function usage(message) {
  if (message) console.error(`measure-ai-timings: ${message}`);
  console.error(
    'usage: measure-ai-timings.mjs [--target ai-fast|playability|single-seed|all] '
    + '[--cache cold|warm|both] [--runs N] [--seed <seed>] [--output <path>]',
  );
  process.exit(2);
}

const TARGET_ARG = argument('--target', 'all');
const CACHE_ARG = argument('--cache', 'both');
const RUNS = Number(argument('--runs', '3'));
const SEED = argument('--seed', 'lh-explorer-small');
const OUTPUT_PATH = resolve(ROOT, argument('--output', '.verification/ai-timing-baselines.json'));

if (!['ai-fast', 'playability', 'single-seed', 'all'].includes(TARGET_ARG)) {
  usage(`unknown --target "${TARGET_ARG}"`);
}
if (!['cold', 'warm', 'both'].includes(CACHE_ARG)) {
  usage(`unknown --cache "${CACHE_ARG}"`);
}
if (!Number.isInteger(RUNS) || RUNS < 1) {
  usage(`--runs must be a positive integer, got "${RUNS}"`);
}

const round1 = (value) => Math.round(value * 10) / 10;
const round2 = (value) => Math.round(value * 100) / 100;

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))];
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    sampleCount: sorted.length,
    median: round1(percentile(sorted, 0.5)),
    p95: round1(percentile(sorted, 0.95)),
    max: round1(sorted.at(-1) ?? 0),
    total: round1(sorted.reduce((sum, v) => sum + v, 0)),
  };
}

function workloadSummary(counts) {
  if (!Array.isArray(counts) || counts.length === 0) return null;
  const sorted = [...counts].sort((a, b) => a - b);
  return {
    sampleCount: counts.length,
    start: counts[0],
    end: counts[counts.length - 1],
    median: Math.round(percentile(sorted, 0.5)),
    max: sorted[sorted.length - 1],
  };
}

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function parseDurationTokenMs(raw) {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(raw.trim());
  if (!match) return 0;
  const value = Number(match[1]);
  if (match[2] === 'ms') return value;
  if (match[2] === 's') return value * 1000;
  return value * 60_000;
}

function parseVitestDuration(output) {
  const clean = stripAnsi(output);
  const pattern = /Duration\s+(\d+(?:\.\d+)?(?:ms|s|m))\s+\(([^)]+)\)/g;
  let lastMatch = null;
  for (const match of clean.matchAll(pattern)) lastMatch = match;
  if (!lastMatch) return null;
  const durationMs = round1(parseDurationTokenMs(lastMatch[1]));
  const details = lastMatch[2];
  const readMetric = (name) => {
    const m = new RegExp(`\\b${name}\\s+(\\d+(?:\\.\\d+)?(?:ms|s|m))\\b`).exec(details);
    return m ? round1(parseDurationTokenMs(m[1])) : 0;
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

function decomposeRunner(totalWallMs, queueWaitMs, vitest) {
  const activeProcessWallMs = Math.max(0, totalWallMs - queueWaitMs);
  const vitestDurationMs = vitest ? Math.min(activeProcessWallMs, Math.max(0, vitest.durationMs)) : 0;
  const processStartupMs = Math.max(0, activeProcessWallMs - vitestDurationMs);
  const activeTestsWallMs = vitest ? Math.min(vitestDurationMs, Math.max(0, vitest.testsMs)) : 0;
  const vitestImportAndSetupWallMs = Math.max(0, vitestDurationMs - activeTestsWallMs);
  const activeTotalMs = processStartupMs + vitestImportAndSetupWallMs + activeTestsWallMs;
  return {
    queueWaitMs: round1(queueWaitMs),
    processStartupMs: round1(processStartupMs),
    vitestImportAndSetupWallMs: round1(vitestImportAndSetupWallMs),
    activeTestsWallMs: round1(activeTestsWallMs),
    activeTotalMs: round1(activeTotalMs),
    totalWithQueueMs: round1(queueWaitMs + activeTotalMs),
    nestedVitestSpans: vitest
      ? {
          transformMs: round1(vitest.transformMs),
          setupMs: round1(vitest.setupMs),
          importMs: round1(vitest.importMs),
          workerSummedTestsMs: round1(vitest.testsMs),
          environmentMs: round1(vitest.environmentMs),
          importAndSetupExTransformMs: round1(Math.max(0, vitest.importMs + vitest.setupMs - vitest.transformMs)),
        }
      : null,
  };
}

function gitMetadata() {
  const rev = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  return {
    sourceRevision: rev.status === 0 ? rev.stdout.trim() : 'unknown',
    dirtyTree: status.status === 0 ? status.stdout.trim().length > 0 : true,
  };
}

function hostPressureSnapshot() {
  const load = loadavg();
  return {
    platform: process.platform,
    arch: process.arch,
    cpuCount: cpus().length,
    loadAvg1m: round2(load[0]),
    loadAvg5m: round2(load[1]),
    freeMemMiB: Math.round(freemem() / (1024 * 1024)),
    totalMemMiB: Math.round(totalmem() / (1024 * 1024)),
  };
}

function clearVitestCache() {
  rmSync(VITEST_CACHE_DIR, { recursive: true, force: true });
}

function readWaitLogMs(path) {
  if (!existsSync(path)) return 0;
  const lines = readFileSync(path, 'utf8').split('\n').map(l => l.trim()).filter(Boolean);
  let totalSec = 0;
  for (const line of lines) {
    const val = Number(line);
    if (Number.isFinite(val) && val > 0) totalSec += val;
  }
  return totalSec * 1000;
}

function runCommandCapture(command, args, envOverrides = {}) {
  return new Promise((resolvePromise) => {
    const started = performance.now();
    const child = spawn(command, args, {
      cwd: ROOT,
      env: { ...process.env, ...envOverrides },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    child.on('error', error => {
      resolvePromise({ status: 1, elapsedMs: performance.now() - started, output: `${output}\n${error.message}` });
    });
    child.on('close', code => {
      resolvePromise({ status: code ?? 1, elapsedMs: performance.now() - started, output });
    });
  });
}

async function runAdmittedSingleVitest(label, vitestArgs, envOverrides = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), 'ai-timing-wait-'));
  const waitLog = join(tempDir, 'wait.log');
  writeFileSync(waitLog, '');
  try {
    const res = await runCommandCapture(
      'sh',
      [
        './scripts/run-with-capacity-slot.sh', label, '--',
        './scripts/run-with-mise.sh', 'yarn', 'vitest', 'run', ...vitestArgs,
      ],
      { ...envOverrides, HVL_WAIT_LOG_FILE: waitLog },
    );
    if (res.status !== 0) {
      throw new Error(`${label} failed with exit ${res.status}:\n${res.output.slice(-2000)}`);
    }
    const queueWaitMs = readWaitLogMs(waitLog);
    const vitest = parseVitestDuration(res.output);
    return {
      breakdown: decomposeRunner(res.elapsedMs, queueWaitMs, vitest),
      output: res.output,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runAdmittedAiFast() {
  const tempDir = mkdtempSync(join(tmpdir(), 'ai-timing-wait-'));
  const waitLog = join(tempDir, 'wait.log');
  writeFileSync(waitLog, '');
  try {
    // Admit the two-process parallel ai-fast pair under one scheduler slot, matching scripts/run-ai-fast-probes.sh,
    // while capturing each sub-process's Vitest Duration separately so overlapping workers are never double-counted.
    const started = performance.now();
    const res = await runCommandCapture(
      'sh',
      [
        './scripts/run-with-capacity-slot.sh', 'ai-timings-fast', '--',
        'bash', './scripts/run-ai-fast-probes.sh',
      ],
      { HVL_WAIT_LOG_FILE: waitLog },
    );
    const totalWallMs = performance.now() - started;
    if (res.status !== 0) {
      throw new Error(`ai-fast failed with exit ${res.status}:\n${res.output.slice(-2000)}`);
    }
    const queueWaitMs = readWaitLogMs(waitLog);
    const clean = stripAnsi(res.output);
    const durations = [...clean.matchAll(/Duration\s+(\d+(?:\.\d+)?(?:ms|s|m))\s+\(([^)]+)\)/g)]
      .map(m => parseVitestDuration(m[0]))
      .filter(Boolean);
    // In parallel 2-process ai-fast, wall time is governed by the slower (critical-path) process, never the sum.
    const criticalVitest = durations.sort((a, b) => b.durationMs - a.durationMs)[0] ?? null;
    const breakdown = decomposeRunner(totalWallMs, queueWaitMs, criticalVitest);
    return {
      breakdown,
      parallelProcesses: durations,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runSingleTarget(target, cacheState, iteration) {
  if (cacheState === 'cold') clearVitestCache();
  const pressureBefore = hostPressureSnapshot();

  if (target === 'ai-fast') {
    const result = await runAdmittedAiFast();
    return {
      iteration,
      cacheState,
      workerConfig: '2x1 workers (pool=threads, --no-isolate, --experimental.fsModuleCache)',
      pressureBefore,
      pressureAfter: hostPressureSnapshot(),
      breakdown: result.breakdown,
      parallelProcesses: result.parallelProcesses,
    };
  }

  if (target === 'playability') {
    const result = await runAdmittedSingleVitest(
      'ai-timings-playability',
      [
        'tests/simulation/ai-playability.test.ts',
        '--experimental.fsModuleCache',
        '--testTimeout=120000',
        '--hookTimeout=120000',
      ],
      { VITEST_MAX_WORKERS: '1' },
    );
    return {
      iteration,
      cacheState,
      workerConfig: 'maxWorkers=1 (pool=threads, --experimental.fsModuleCache)',
      pressureBefore,
      pressureAfter: hostPressureSnapshot(),
      breakdown: result.breakdown,
    };
  }

  if (target === 'single-seed') {
    const testPath = `tests/simulation/long-horizon/matrix/${SEED}.test.ts`;
    if (!existsSync(resolve(ROOT, testPath))) {
      throw new Error(`single-seed test file not found: ${testPath}`);
    }
    const timingsPath = resolve(ROOT, `.verification/ai-long-horizon/${SEED}.timings.json`);
    rmSync(timingsPath, { force: true });

    const result = await runAdmittedSingleVitest(
      `ai-timings-${SEED}`,
      [
        '--config', 'vitest.long-horizon.config.ts',
        '--testTimeout=1800000', '--hookTimeout=1800000',
        '--maxWorkers=1',
        testPath,
        '-t', 'completes a deterministic campaign',
      ],
      { VITEST_MAX_WORKERS: '1' },
    );

    let campaign = null;
    if (existsSync(timingsPath)) {
      const raw = JSON.parse(readFileSync(timingsPath, 'utf8'));
      const sumArr = (arr) => (Array.isArray(arr) ? arr.reduce((a, b) => a + b, 0) : 0);
      const majorAIMs = round1(sumArr(raw.majorAIDurationsMs));
      const worldMs = round1(sumArr(raw.worldDurationsMs));
      const otherGameMs = round1(sumArr(raw.otherGameDurationsMs));
      const fixtureChecksMs = round1(sumArr(raw.fixtureChecksDurationsMs));
      const observerMs = round1(sumArr(raw.observerDurationsMs));
      const saveReloadMs = round1(sumArr(raw.saveReloadDurationsMs));
      campaign = {
        workload: {
          seed: raw.seed,
          challenge: raw.challenge,
          mapSize: raw.mapSize,
          roundRange: raw.roundRange,
          rounds: Array.isArray(raw.roundDurationsMs) ? raw.roundDurationsMs.length : 0,
          units: workloadSummary(raw.roundUnitCounts),
          cities: workloadSummary(raw.roundCityCounts),
        },
        inGameInstrumentationActive: Boolean(raw.inGameInstrumentationActive),
        phasesMs: {
          worldgenMs: round1(raw.worldgenMs ?? 0),
          snapshotRestoreMs: round1(raw.snapshotRestoreMs ?? 0),
          fixtureSetupMs: round1(raw.fixtureSetupMs ?? 0),
          majorAIMs,
          worldMs,
          otherGameMs,
          fixtureChecksMs,
          observerMs,
          saveReloadMs,
          postLoopChecksMs: round1(raw.postLoopChecksMs ?? 0),
          reportingMs: round1(raw.reportingMs ?? 0),
        },
        perRoundMs: {
          majorAI: stats(raw.majorAIDurationsMs ?? []),
          world: stats(raw.worldDurationsMs ?? []),
          otherGame: stats(raw.otherGameDurationsMs ?? []),
          fixtureChecks: stats(raw.fixtureChecksDurationsMs ?? []),
          observer: stats(raw.observerDurationsMs ?? []),
        },
      };
    }

    return {
      iteration,
      cacheState,
      workerConfig: 'maxWorkers=1 (pool=threads, vitest.long-horizon.config.ts)',
      pressureBefore,
      pressureAfter: hostPressureSnapshot(),
      breakdown: result.breakdown,
      campaign,
    };
  }

  throw new Error(`unsupported target: ${target}`);
}

function summarizeTargetRuns(runs) {
  const base = {
    sampleCount: runs.length,
    meetsMinimumRuns: runs.length >= 3,
    workerConfig: runs[0]?.workerConfig ?? 'unknown',
    cacheState: runs[0]?.cacheState ?? 'unknown',
    queueWaitMs: stats(runs.map(r => r.breakdown.queueWaitMs)),
    processStartupMs: stats(runs.map(r => r.breakdown.processStartupMs)),
    vitestImportAndSetupWallMs: stats(runs.map(r => r.breakdown.vitestImportAndSetupWallMs)),
    activeTestsWallMs: stats(runs.map(r => r.breakdown.activeTestsWallMs)),
    activeTotalMs: stats(runs.map(r => r.breakdown.activeTotalMs)),
    totalWithQueueMs: stats(runs.map(r => r.breakdown.totalWithQueueMs)),
    nestedTransformMs: stats(runs.map(r => r.breakdown.nestedVitestSpans?.transformMs ?? 0)),
    nestedImportMs: stats(runs.map(r => r.breakdown.nestedVitestSpans?.importMs ?? 0)),
  };

  const withCampaign = runs.filter(r => r.campaign);
  if (withCampaign.length > 0) {
    base.campaign = {
      workload: withCampaign[0].campaign.workload,
      inGameInstrumentationActive: withCampaign[0].campaign.inGameInstrumentationActive,
      worldgenMs: stats(withCampaign.map(r => r.campaign.phasesMs.worldgenMs)),
      snapshotRestoreMs: stats(withCampaign.map(r => r.campaign.phasesMs.snapshotRestoreMs)),
      fixtureSetupMs: stats(withCampaign.map(r => r.campaign.phasesMs.fixtureSetupMs)),
      majorAIMs: stats(withCampaign.map(r => r.campaign.phasesMs.majorAIMs)),
      worldMs: stats(withCampaign.map(r => r.campaign.phasesMs.worldMs)),
      otherGameMs: stats(withCampaign.map(r => r.campaign.phasesMs.otherGameMs)),
      fixtureChecksMs: stats(withCampaign.map(r => r.campaign.phasesMs.fixtureChecksMs)),
      observerMs: stats(withCampaign.map(r => r.campaign.phasesMs.observerMs)),
      saveReloadMs: stats(withCampaign.map(r => r.campaign.phasesMs.saveReloadMs)),
      postLoopChecksMs: stats(withCampaign.map(r => r.campaign.phasesMs.postLoopChecksMs)),
      reportingMs: stats(withCampaign.map(r => r.campaign.phasesMs.reportingMs)),
    };
  }
  return base;
}

const MERGE_EXISTING = process.argv.includes('--merge');
const APPEND_RUNS = process.argv.includes('--append');
const targets = TARGET_ARG === 'all' ? ['ai-fast', 'playability', 'single-seed'] : [TARGET_ARG];
const caches = CACHE_ARG === 'both' ? ['cold', 'warm'] : [CACHE_ARG];

const git = gitMetadata();
const existing = (MERGE_EXISTING || APPEND_RUNS) && existsSync(OUTPUT_PATH)
  ? JSON.parse(readFileSync(OUTPUT_PATH, 'utf8'))
  : null;
const report = {
  schemaVersion: 1,
  issue: '#2444',
  measuredAtUtc: new Date().toISOString(),
  sourceRevision: git.sourceRevision,
  dirtyTree: git.dirtyTree,
  nodeVersion: process.version,
  host: hostPressureSnapshot(),
  runsPerSetting: RUNS,
  singleSeed: SEED,
  results: existing?.results ? { ...existing.results } : {},
};

function writeReport() {
  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  writeFileSync(OUTPUT_PATH, `${JSON.stringify(report, null, 2)}\n`);
}

for (const target of targets) {
  report.results[target] = { ...(report.results[target] ?? {}) };
  for (const cacheState of caches) {
    if (cacheState === 'warm' && !existsSync(VITEST_CACHE_DIR)) {
      console.error(`[measure-ai-timings] warming cache for ${target}...`);
      await runSingleTarget(target, 'warm', 0);
    }
    const priorRuns = APPEND_RUNS ? (report.results[target][cacheState]?.runs ?? []) : [];
    const runs = [...priorRuns];
    for (let i = 1; i <= RUNS; i += 1) {
      const iterNum = priorRuns.length + i;
      console.error(`[measure-ai-timings] running ${target} (${cacheState}) ${i}/${RUNS} (total #${iterNum})...`);
      runs.push(await runSingleTarget(target, cacheState, iterNum));
      report.results[target][cacheState] = {
        summary: summarizeTargetRuns(runs),
        runs,
      };
      writeReport();
    }
  }
}

console.log(`Wrote AI timing baselines to ${OUTPUT_PATH}`);
console.log(`Revision: ${report.sourceRevision.slice(0, 10)} (dirty=${report.dirtyTree}) | Node: ${report.nodeVersion} | CPUs: ${report.host.cpuCount} | Load(1m/5m): ${report.host.loadAvg1m}/${report.host.loadAvg5m}`);
console.log('');
console.log('| Target | Cache | N | Queue median | Startup median | Import/Setup median (nested transform) | Tests median | Active Total median |');
console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const target of targets) {
  for (const cacheState of caches) {
    const s = report.results[target][cacheState].summary;
    const fmt = (ms) => `${(ms / 1000).toFixed(2)}s`;
    console.log(
      `| ${target} | ${cacheState} | ${s.sampleCount} | ${fmt(s.queueWaitMs.median)} | ${fmt(s.processStartupMs.median)} | ${fmt(s.vitestImportAndSetupWallMs.median)} (${fmt(s.nestedTransformMs.median)}) | ${fmt(s.activeTestsWallMs.median)} | ${fmt(s.activeTotalMs.median)} |`,
    );
  }
}
