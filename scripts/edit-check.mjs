#!/usr/bin/env node
// Edit-time check (#2000): an incremental type check plus the Vitest tests nearest the changed files, so a type error
// or a regression in a direct importer is reported while the agent is still working, not at the push gate.
//
//   node scripts/edit-check.mjs              run both checks for this worktree's change set (`./scripts/dev.sh check`)
//   node scripts/edit-check.mjs --if-changed the same, but only when the tree differs from the last checked one
//                                            (the Stop hook: once per turn that edited something)
//   node scripts/edit-check.mjs --list       print the selected test files and run nothing
//
// The change set is every src/ and tests/ .ts/.tsx file that differs from the merge-base with origin/main, staged,
// unstaged or untracked, and still exists.
//
// Test selection, read statically from import statements (relative paths and the `@/` alias):
//   - a changed test file;
//   - the mirrored test of a changed src file (tests/<path>.test.ts);
//   - every test file that imports a changed src file, or imports a src file that imports it (one importer level).
// The importers are bounded by measured cost (#2116): a mid-graph system file reached 271 test files, 535 CPU-s, on
// every agent turn, as an interactive scheduler job. Changed and mirrored tests always run. Direct importers follow, cheapest
// first by their measured time in scripts/ci-test-shards.json, while the total stays within TEST_BUDGET_SECONDS;
// second-level importers run only when every direct importer fit. CI runs deferred default tests.
// Vitest runs on at most EDIT_CHECK_WORKERS workers under local admission, so the cost does not grow
// with the host's core count.
// Not `vitest related`: that follows the graph transitively, and a core module such as combat-system.ts reaches 500
// test files through the turn manager (a 400 s run). The heavy simulation files the regular push-gate selection leaves
// out (SLOW_TEST_FILES in scripts/run-tests-by-local-tier.sh) are left out here too. CI's full suite runs everything.
//
// Exit 0 when both pass or there is nothing to check, 1 when either fails (the first 30 error lines of each are
// printed), 2 on a usage error.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assignedTests } from './verification-shards.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = join(ROOT, '.vite');
const TSBUILDINFO = join(STATE_DIR, 'tsc-edit-check.tsbuildinfo');
const STAMP = join(ROOT, '.verification', 'edit-check.stamp');
const LOCAL_TIERS = join(ROOT, 'scripts', 'run-tests-by-local-tier.sh');
const SHARD_TIMINGS = join(ROOT, 'scripts', 'ci-test-shards.json');
const MAX_ERROR_LINES = 30;
const PUBLICATION = process.argv[2] === '--publication-list';
const TEST_BUDGET_SECONDS = PUBLICATION ? 45 : 15;
const MAX_IMPORTERS = PUBLICATION ? 35 : 10;
// A test file the timing map does not know yet (new since its last regeneration) is costed at this.
const UNMEASURED_TEST_SECONDS = 2;
// What a file costs beyond its measured test time: worker start, imports, collection. Measured on the dev host
// (#2116), Vitest on 2 workers: 118 mostly mid-sized files in 48 s (about 0.3 s a file over their recorded time) and
// 188 tiny ones in 74 s (about 0.75 s a file). Without it a core module's hundreds of sub-second files all "fit".
const PER_FILE_OVERHEAD_SECONDS = 0.6;
const EDIT_CHECK_WORKERS = '2';
const FLAGS = new Set(['--if-changed', '--list', '--publication-list']);

const args = process.argv.slice(2);
if (args.some(arg => !FLAGS.has(arg))) {
  console.error('usage: node scripts/edit-check.mjs [--if-changed] [--list] | --publication-list');
  process.exit(2);
}
const IF_CHANGED = args.includes('--if-changed');
const LIST_ONLY = PUBLICATION || args.includes('--list');

function git(...gitArgs) {
  const result = spawnSync('git', gitArgs, { cwd: ROOT, encoding: 'utf8' });
  if (PUBLICATION && result.status !== 0) process.exit(2);
  return result.status === 0 ? result.stdout : '';
}

function lines(text) {
  return text.split('\n').map(line => line.trim()).filter(Boolean);
}

const isTs = path => /\.tsx?$/.test(path) && !path.endsWith('.d.ts');
const isTest = path => /^tests\/.+\.test\.tsx?$/.test(path);
const isNonVitestPath = path =>
  /^docs\//.test(path)
  || /^[^/]+\.md$/.test(path)
  || /^\.claude\/(hooks|rules)\//.test(path)
  || path === '.claude/settings.json'
  || /^\.agents\//.test(path)
  || /^tests\/hooks\//.test(path)
  || path === 'mise.toml';

function mirrorTestFor(srcPath) {
  const stem = `tests/${srcPath.slice('src/'.length).replace(/\.tsx?$/, '')}`;
  for (const ext of ['.test.ts', '.test.tsx']) {
    if (existsSync(join(ROOT, stem + ext))) return stem + ext;
  }
  return `${stem}.test.ts`;
}

function changedFiles() {
  const base = git('merge-base', 'HEAD', 'origin/main').trim();
  if (PUBLICATION) {
    // Fail back to regular on dirty trees, deletes/renames, tools, fixtures,
    // unmirrored modules or tests outside the default CI matrix.
    if (!base || git('status', '--porcelain', '--untracked-files=all')) process.exit(2);
    const diff = git('diff', '--name-status', '-z', base, 'HEAD').split('\0');
    const changed = [];
    let sawNonVitest = false;
    const slow = slowTestFiles();
    for (let i = 0; i < diff.length - 1; i += 2) {
      const status = diff[i];
      const path = diff[i + 1];
      if ((status === 'M' || status === 'A') && isNonVitestPath(path)) {
        sawNonVitest = true;
        continue;
      }
      if ((status !== 'M' && status !== 'A') || !/^(src|tests)\/[\w./-]+\.tsx?$/.test(path) || !isTs(path)) process.exit(2);
      const mirror = path.startsWith('src/') ? mirrorTestFor(path) : path;
      if (!isTest(mirror) || !existsSync(join(ROOT, mirror)) || slow.has(mirror)) process.exit(2);
      changed.push(path);
    }
    if (!changed.length) {
      if (sawNonVitest && existsSync(join(ROOT, 'tests/smoke.test.ts'))) return ['tests/smoke.test.ts'];
      process.exit(2);
    }
    return changed;
  }
  const paths = new Set([
    ...(base ? lines(git('diff', '--name-only', base, 'HEAD')) : []),
    ...lines(git('diff', '--name-only', 'HEAD')),
    ...lines(git('ls-files', '--others', '--exclude-standard')),
  ]);
  return [...paths]
    .filter(path => /^(src|tests)\//.test(path) && isTs(path))
    .filter(path => existsSync(join(ROOT, path)))
    .sort();
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(path));
    else if (isTs(path)) out.push(path);
  }
  return out;
}

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g;

// Resolve an import specifier to a repo-relative .ts/.tsx file, or null for a package import.
function resolveImport(fromFile, specifier) {
  let base;
  if (specifier.startsWith('@/')) base = `src/${specifier.slice(2)}`;
  else if (specifier.startsWith('.')) base = relative(ROOT, normalize(join(ROOT, dirname(fromFile), specifier)));
  else return null;
  base = base.replace(/\.(js|ts|tsx)$/, '');
  for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    const full = join(ROOT, candidate);
    if (existsSync(full) && statSync(full).isFile()) return candidate;
  }
  return null;
}

// importer map: file -> set of files that import it.
function importers() {
  const map = new Map();
  for (const file of [...walk('src'), ...walk('tests')]) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const match of text.matchAll(IMPORT_RE)) {
      const target = resolveImport(file, match[1]);
      if (!target) continue;
      if (!map.has(target)) map.set(target, new Set());
      map.get(target).add(file);
    }
  }
  return map;
}

// The heavy simulation files the regular push-gate selection leaves out (#608), read from the one list that defines
// them.
function slowTestFiles() {
  const match = /^SLOW_TEST_FILES="([^"]*)"/m.exec(readFileSync(LOCAL_TIERS, 'utf8'));
  if (!match) throw new Error(`edit-check: SLOW_TEST_FILES not found in ${LOCAL_TIERS}`);
  return new Set(lines(match[1]));
}

// Measured seconds per test file, from the CI shard map (milliseconds there); empty when the map is absent.
function testSeconds(candidates) {
  let manifest;
  try {
    manifest = existsSync(SHARD_TIMINGS) ? JSON.parse(readFileSync(SHARD_TIMINGS, 'utf8')) : null;
    if (PUBLICATION) {
      // Include slow tests and over-budget importers before pruning. A nonzero
      // exit with no list makes run-test-suite.sh run its regular selection.
      const covered = assignedTests(manifest);
      for (const file of candidates) {
        if (!covered.has(file)) throw new Error(`No required CI shard for ${file}`);
      }
    }
  } catch (error) {
    if (!PUBLICATION) throw error;
    console.error(`Publication: ${error.message}; using regular selection`);
    process.exit(2);
  }
  const files = manifest?.files ?? {};
  return new Map(Object.entries(files).map(([file, ms]) => [file, ms / 1000]));
}

// Tier 0: changed and mirrored tests, always run. Tier 1: direct importers. Tier 2: importers of a src importer.
// Tiers 1 and 2 are spent cheapest first against the budget; tier 2 only when all of tier 1 fit (#2116).
function selectTests(changed) {
  const byTarget = importers();
  const tiers = [new Set(), new Set(), new Set()];
  for (const file of changed) {
    if (isTest(file)) { tiers[0].add(file); continue; }
    if (!file.startsWith('src/')) continue;
    const mirror = mirrorTestFor(file);
    if (existsSync(join(ROOT, mirror))) tiers[0].add(mirror);
    for (const importer of byTarget.get(file) ?? []) {
      if (isTest(importer)) tiers[1].add(importer);
      else if (importer.startsWith('src/')) {
        for (const second of byTarget.get(importer) ?? []) if (isTest(second)) tiers[2].add(second);
      }
    }
  }
  const slow = slowTestFiles();
  const skippedSlow = new Set();
  const seen = new Set();
  const tierLists = tiers.map(tier => [...tier].filter(test => {
    if (seen.has(test)) return false;
    seen.add(test);
    if (slow.has(test)) { skippedSlow.add(test); return false; }
    return true;
  }));
  const seconds = testSeconds(seen);
  const cost = test => (seconds.get(test) ?? UNMEASURED_TEST_SECONDS) + PER_FILE_OVERHEAD_SECONDS;
  const kept = [...tierLists[0]];
  let spent = kept.reduce((sum, test) => sum + cost(test), 0);
  const cut = [];
  for (const tier of tierLists.slice(1)) {
    if (cut.length > 0) { cut.push(...tier); continue; }
    const ranked = [...tier].sort((a, b) => cost(a) - cost(b) || (a < b ? -1 : a > b ? 1 : 0));
    for (const test of ranked) {
      if (!cut.length && kept.length - tierLists[0].length < MAX_IMPORTERS && spent + cost(test) <= TEST_BUDGET_SECONDS) {
        kept.push(test);
        spent += cost(test);
      }
      else cut.push(test);
    }
  }
  return {
    tests: kept.sort(),
    skippedSlow: [...skippedSlow].sort(),
    cut: cut.sort(),
    cutSeconds: cut.reduce((sum, test) => sum + cost(test), 0),
  };
}

// What the last check saw: HEAD, the uncommitted diff, and the content of every changed file (untracked ones too).
function fingerprint(files) {
  const hash = createHash('sha256');
  hash.update(git('rev-parse', 'HEAD'));
  hash.update(git('diff', 'HEAD'));
  for (const file of files) hash.update(`\0${file}\0`).update(readFileSync(join(ROOT, file)));
  return hash.digest('hex');
}

function run(label, command, commandArgs, extraEnv = {}) {
  const started = Date.now();
  const result = spawnSync(command, commandArgs, {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: '0', ...extraEnv },
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.status === 0) {
    console.log(`edit-check: ${label} ok (${seconds}s)`);
    return null;
  }
  console.log(`edit-check: ${label} FAILED (${seconds}s)`);
  return `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? `\n${result.error.message}` : ''}`;
}

function firstErrors(output, pattern) {
  const all = lines(output);
  const matching = all.filter(line => pattern.test(line));
  const shown = (matching.length > 0 ? matching : all.slice(-MAX_ERROR_LINES)).slice(0, MAX_ERROR_LINES);
  for (const line of shown) console.log(`  ${line}`);
  if (matching.length > MAX_ERROR_LINES) console.log(`  … ${matching.length - MAX_ERROR_LINES} more`);
}

const files = changedFiles();
if (files.length === 0) {
  if (!IF_CHANGED) console.log('edit-check: no changed src/ or tests/ TypeScript files; nothing to check');
  process.exit(0);
}

const { tests, skippedSlow, cut, cutSeconds } = selectTests(files);
if (LIST_ONLY) {
  if (PUBLICATION && (!tests.length || tests.some(t => !/^tests\/[\w./-]+\.test\.tsx?$/.test(t)))) process.exit(2);
  for (const test of tests) console.log(test);
  if (!PUBLICATION) for (const test of cut) console.error(`over budget: ${test}`);
  else console.error(`Publication: ${tests.length} related files, ${cut.length + skippedSlow.length} deferred to CI`);
  process.exit(0);
}

const print = fingerprint(files);
if (IF_CHANGED && existsSync(STAMP) && readFileSync(STAMP, 'utf8').trim() === print) process.exit(0);
// Same-worktree requests are serialized. Only share a successful check that
// finished after this request arrived, with the same input fingerprint.
const success = STAMP + '.passed';
const requested = Number(process.env.VERIFICATION_EDIT_REQUEST_MS);
if (requested > 0 && existsSync(success) && statSync(success).mtimeMs >= requested &&
    readFileSync(success, 'utf8').trim() === print) {
  console.log('edit-check: identical concurrent check passed');
  process.exit(0);
}

console.log(`edit-check: ${files.length} changed file(s), ${tests.length} test file(s) selected` +
  (skippedSlow.length ? ` (${skippedSlow.length} heavy simulation file(s) left to CI)` : ''));
if (cut.length > 0) {
  console.log(`edit-check: ${cut.length} more importer test file(s) (~${Math.round(cutSeconds)}s measured) are over the ` +
    `${TEST_BUDGET_SECONDS}s / ${MAX_IMPORTERS} importer edit-time budget; CI runs them`);
}
mkdirSync(STATE_DIR, { recursive: true });
let failed = false;

const tscOutput = run('tsc (incremental)', 'yarn', ['tsc', '--noEmit', '--incremental', '--tsBuildInfoFile', TSBUILDINFO]);
if (tscOutput !== null) {
  failed = true;
  firstErrors(tscOutput, /error TS\d+/);
}

if (tests.length > 0) {
  const vitestOutput = run('vitest', 'yarn', ['vitest', 'run', ...tests],
    { VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS ?? EDIT_CHECK_WORKERS });
  if (vitestOutput !== null) {
    failed = true;
    firstErrors(vitestOutput, /^(FAIL|×|AssertionError|Error:)/);
  }
}

// Record what was checked, pass or fail, so --if-changed does not re-run the same tree on the next turn.
mkdirSync(dirname(STAMP), { recursive: true });
if (fingerprint(changedFiles()) === print) {
  writeFileSync(STAMP, `${print}\n`);
  if (!failed) writeFileSync(success, `${print}\n`);
} else {
  console.log('edit-check: inputs changed during verification; result is stale');
  process.exit(1);
}

if (failed) {
  console.log('edit-check: fix the errors above; re-run with ./scripts/dev.sh check');
  process.exit(1);
}
