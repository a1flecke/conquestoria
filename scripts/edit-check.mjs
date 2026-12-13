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

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = join(ROOT, '.vite');
const TSBUILDINFO = join(STATE_DIR, 'tsc-edit-check.tsbuildinfo');
const STAMP = join(ROOT, '.verification', 'edit-check.stamp');
const LOCAL_TIERS = join(ROOT, 'scripts', 'run-tests-by-local-tier.sh');
const MAX_ERROR_LINES = 30;
const FLAGS = new Set(['--if-changed', '--list']);

const args = process.argv.slice(2);
if (args.some(arg => !FLAGS.has(arg))) {
  console.error('usage: node scripts/edit-check.mjs [--if-changed] [--list]');
  process.exit(2);
}
const IF_CHANGED = args.includes('--if-changed');
const LIST_ONLY = args.includes('--list');

function git(...gitArgs) {
  const result = spawnSync('git', gitArgs, { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout : '';
}

function lines(text) {
  return text.split('\n').map(line => line.trim()).filter(Boolean);
}

const isTs = path => /\.tsx?$/.test(path) && !path.endsWith('.d.ts');
const isTest = path => /^tests\/.+\.test\.tsx?$/.test(path);

function changedFiles() {
  const base = git('merge-base', 'HEAD', 'origin/main').trim();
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

function selectTests(changed) {
  const byTarget = importers();
  const selected = new Set();
  for (const file of changed) {
    if (isTest(file)) { selected.add(file); continue; }
    if (!file.startsWith('src/')) continue;
    const mirror = `tests/${file.slice('src/'.length).replace(/\.tsx?$/, '.test.ts')}`;
    if (existsSync(join(ROOT, mirror))) selected.add(mirror);
    const direct = byTarget.get(file) ?? new Set();
    for (const importer of direct) {
      if (isTest(importer)) selected.add(importer);
      else if (importer.startsWith('src/')) {
        for (const second of byTarget.get(importer) ?? []) if (isTest(second)) selected.add(second);
      }
    }
  }
  const slow = slowTestFiles();
  const kept = [...selected].filter(test => !slow.has(test)).sort();
  return { tests: kept, skippedSlow: [...selected].filter(test => slow.has(test)).sort() };
}

// What the last check saw: HEAD, the uncommitted diff, and the content of every changed file (untracked ones too).
function fingerprint(files) {
  const hash = createHash('sha256');
  hash.update(git('rev-parse', 'HEAD'));
  hash.update(git('diff', 'HEAD'));
  for (const file of files) hash.update(`\0${file}\0`).update(readFileSync(join(ROOT, file)));
  return hash.digest('hex');
}

function run(label, command, commandArgs) {
  const started = Date.now();
  const result = spawnSync(command, commandArgs, {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: '0' },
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

const { tests, skippedSlow } = selectTests(files);
if (LIST_ONLY) {
  for (const test of tests) console.log(test);
  process.exit(0);
}

const print = fingerprint(files);
if (IF_CHANGED && existsSync(STAMP) && readFileSync(STAMP, 'utf8').trim() === print) process.exit(0);

console.log(`edit-check: ${files.length} changed file(s), ${tests.length} test file(s) selected` +
  (skippedSlow.length ? ` (${skippedSlow.length} heavy simulation file(s) left to CI)` : ''));
mkdirSync(STATE_DIR, { recursive: true });
let failed = false;

const tscOutput = run('tsc (incremental)', 'yarn', ['tsc', '--noEmit', '--incremental', '--tsBuildInfoFile', TSBUILDINFO]);
if (tscOutput !== null) {
  failed = true;
  firstErrors(tscOutput, /error TS\d+/);
}

if (tests.length > 0) {
  const vitestOutput = run('vitest', 'yarn', ['vitest', 'run', ...tests]);
  if (vitestOutput !== null) {
    failed = true;
    firstErrors(vitestOutput, /^(FAIL|×|AssertionError|Error:)/);
  }
}

// Record what was checked, pass or fail, so --if-changed does not re-run the same tree on the next turn.
mkdirSync(dirname(STAMP), { recursive: true });
writeFileSync(STAMP, `${print}\n`);

if (failed) {
  console.log('edit-check: fix the errors above; re-run with ./scripts/dev.sh check');
  process.exit(1);
}
