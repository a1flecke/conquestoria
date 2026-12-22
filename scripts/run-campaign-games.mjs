#!/usr/bin/env node
// #1934: plays the long-horizon campaigns, each test file as a verification job of its own.
//
// run-ai-long-horizon.sh runs this once it holds the campaign mutex. Every game waits for its own admission under the
// caller `ai-long-game`: the scheduler always lets one play, and up to two more while no suite runs or waits
// (`GAME_CALLER` in scripts/verification_policy.py), so a campaign fills a quiet host and gives a busy one back.
//
// CAMPAIGN_FINISHED_FILE lists the files that already passed in this run, so a retry after a stall replays the rest.
// Exits 0 when every file passed, 125 when the only failures were stalls, else with the first real failure's status.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';

const SUITE = 'simulation/long-horizon';
const STALLED = 125;
// By measured time (campaign-scenarios.ts), slowest first, so none is left to play alone at the end. An unlisted
// campaign goes after these.
const SLOWEST_FIRST = [
  'lh-veteran-large', 'lh-standard-medium', 'lh-veteran-medium', 'lh-late-era-medium', 'lh-standard-large',
  'lh-explorer-small', 'lh-hotseat-medium', 'lh-veteran-small', 'lh-standard-small',
];

const testFiles = directory => readdirSync(`tests/${directory}`).filter(name => name.endsWith('.test.ts')).sort();
const rank = name => {
  const index = SLOWEST_FIRST.indexOf(name.replace(/\.test\.ts$/, ''));
  return index < 0 ? SLOWEST_FIRST.length : index;
};
const jobs = [
  ...testFiles(`${SUITE}/matrix`).sort((left, right) => rank(left) - rank(right))
    .map(name => ({ name: name.replace(/\.test\.ts$/, ''), files: [`${SUITE}/matrix/${name}`] })),
  { name: 'short-checks', files: testFiles(SUITE).map(name => `${SUITE}/${name}`) },
];

const finishedFile = process.env.CAMPAIGN_FINISHED_FILE;
const finished = new Set(finishedFile && existsSync(finishedFile) ? readFileSync(finishedFile, 'utf8').split('\n') : []);
const queue = jobs.filter(job => job.files.length > 0 && !finished.has(job.name));
const lanes = Number(process.env.AI_LONG_HORIZON_WORKERS ?? 3);
if (!Number.isInteger(lanes) || lanes < 1) {
  console.error(`run-campaign-games: AI_LONG_HORIZON_WORKERS must be a positive integer, got '${process.env.AI_LONG_HORIZON_WORKERS}'`);
  process.exit(2);
}

const playing = new Set();
let cancelled = 0;
for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    cancelled ||= status;
    for (const child of playing) child.kill(signal);
  });
}

function play(job) {
  return new Promise(resolve => {
    const started = Date.now();
    // The 8400 s ceiling stays larger than campaign-scenarios.ts's own SCENARIO_TIMEOUT_MS (#1125).
    const child = spawn('sh', [
      './scripts/run-with-mise.sh', 'node', './scripts/run-with-timeout.mjs', '8400', 'ai-long-horizon', '--',
      './scripts/run-with-mise.sh', 'yarn', 'vitest', 'run', '--config', 'vitest.long-horizon.config.ts',
      '--testTimeout=1800000', '--hookTimeout=1800000', '--maxWorkers=1', ...job.files,
    ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, VERIFICATION_CALLER: 'ai-long-game' } });
    playing.add(child);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => {
      output += chunk;
      // Say why a game waits while it waits; everything else is printed whole once the game ends.
      for (const line of String(chunk).split('\n')) if (line.startsWith('verification: ')) console.log(`${job.name}: ${line}`);
    });
    const end = status => {
      playing.delete(child);
      const minutes = ((Date.now() - started) / 60_000).toFixed(1);
      console.log(`\n=== ${job.name}: ${status === 0 ? 'passed' : `exit ${status}`} after ${minutes} min, waiting included ===\n${output}`);
      resolve(status);
    };
    child.on('error', error => { output += `${error}\n`; end(1); });
    child.on('close', code => end(code ?? 1));
  });
}

const statuses = [];
async function lane() {
  while (!cancelled) {
    const job = queue.shift();
    if (!job) return;
    const status = await play(job);
    if (status === 0 && finishedFile) appendFileSync(finishedFile, `${job.name}\n`);
    statuses.push(status);
  }
}
await Promise.all(Array.from({ length: lanes }, lane));

const failures = statuses.filter(status => status !== 0);
process.exitCode = cancelled || (failures.find(status => status !== STALLED) ?? failures[0] ?? 0);
