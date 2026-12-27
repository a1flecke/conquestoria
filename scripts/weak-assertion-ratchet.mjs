#!/usr/bin/env node
// #1988: shrink-only ratchet for weak assertions in `*.test.ts` files under MEASURED_DIRS.
//
// Weak matchers (`toBeTruthy`, `toBeDefined`, `not.toThrow`, `not.toBeNull`) can pass without proving
// the behavior a test names. This script parses each test file with TypeScript's AST (ignoring comments
// and string literals) and counts occurrences per file against `scripts/data/weak-assertion-baseline.json`.
//
// Modes:
//   check [--previous <baseline.json>]
//            Exit 1 if any file has more weak assertions than its baseline (or a new file has > 0),
//            or with --previous if the baseline itself grew relative to the merge base.
//   refresh  Lower or drop entries in scripts/data/weak-assertion-baseline.json; refuses any growth.
//   init     Record the current counts as scripts/data/weak-assertion-baseline.json.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_REL = 'scripts/data/weak-assertion-baseline.json';
export const BASELINE_VERSION = 1;

const DIRECT_WEAK_MATCHERS = new Set(['toBeTruthy', 'toBeDefined']);
const NEGATED_WEAK_MATCHERS = new Set(['toThrow', 'toBeNull']);

const toPosix = (p) => p.split('\\').join('/');

/** Count weak assertion calls in TypeScript source text via AST (comments/strings ignored). */
export function countWeakAssertionsInSource(sourceText, fileName = 'test.ts') {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  let count = 0;

  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const matcher = node.expression.name.text;
      if (DIRECT_WEAK_MATCHERS.has(matcher)) {
        count++;
      } else if (
        NEGATED_WEAK_MATCHERS.has(matcher) &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === 'not'
      ) {
        count++;
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return count;
}

/** Measured folders. Kernel and worldgen tests moved out of tests/systems (#2056) and stay covered. */
const MEASURED_DIRS = ['tests/domain', 'tests/systems', 'tests/kernel', 'tests/engine/worldgen'];
/** Single tests that moved from tests/systems into a folder that is not measured (#2056); they stay covered too. */
const MEASURED_FILES = [
  'tests/application/big-moment-queue.test.ts',
  'tests/application/pacing-audit.test.ts',
  'tests/adapters/devtools/ai-decision-debug.test.ts',
  'tests/engine/setup/ai-roster-selection.test.ts',
];

/** Measure weak assertion counts per test file under the measured folders. */
export function measureWeakAssertions(root = ROOT) {
  const counts = {};
  const measure = (full) => {
    const rel = toPosix(relative(root, full));
    const n = countWeakAssertionsInSource(readFileSync(full, 'utf8'), rel);
    if (n > 0) counts[rel] = n;
  };
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
        measure(full);
      }
    }
  };
  for (const dir of MEASURED_DIRS) walk(join(root, dir));
  for (const file of MEASURED_FILES) measure(join(root, file));
  const sorted = {};
  for (const key of Object.keys(counts).sort()) sorted[key] = counts[key];
  return sorted;
}

export function totalCount(filesMap) {
  return Object.values(filesMap).reduce((sum, n) => sum + n, 0);
}

export function diffCounts(current, baseline) {
  const grown = [];
  const shrunk = [];
  for (const [file, count] of Object.entries(current).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const prev = baseline[file] ?? 0;
    if (count > prev) grown.push({ file, prev, count });
    else if (count < prev) shrunk.push({ file, prev, count });
  }
  for (const [file, prev] of Object.entries(baseline).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!(file in current) && prev > 0) shrunk.push({ file, prev, count: 0 });
  }
  return { grown, shrunk };
}

function readBaseline(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return raw.files && typeof raw.files === 'object' ? raw.files : {};
}

function writeBaseline(path, files) {
  const sorted = {};
  for (const k of Object.keys(files).sort()) {
    if (files[k] > 0) sorted[k] = files[k];
  }
  const payload = { version: BASELINE_VERSION, total: totalCount(sorted), files: sorted };
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`);
}

function parseArgs(argv) {
  const mode = argv[0];
  let previous = null;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--previous' && argv[i + 1]) previous = resolve(argv[++i]);
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return { mode, previous };
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    console.error('usage: weak-assertion-ratchet.mjs check [--previous <path>] | refresh | init');
    return 2;
  }

  const baselinePath = resolve(ROOT, BASELINE_REL);
  const current = measureWeakAssertions(ROOT);

  if (args.mode === 'init') {
    writeBaseline(baselinePath, current);
    console.log(`wrote ${BASELINE_REL} (${totalCount(current)} weak assertions across ${Object.keys(current).length} files)`);
    return 0;
  }

  if (args.mode === 'refresh') {
    const baseline = readBaseline(baselinePath);
    const { grown, shrunk } = diffCounts(current, baseline);
    if (grown.length > 0) {
      console.error(`weak-assertions refresh refused: ${grown.length} file(s) grew:`);
      for (const g of grown) console.error(`  + ${g.file}: ${g.prev} -> ${g.count}`);
      return 1;
    }
    writeBaseline(baselinePath, current);
    console.log(`updated ${BASELINE_REL} (${shrunk.length} file(s) tightened; total now ${totalCount(current)})`);
    return 0;
  }

  if (args.mode !== 'check') {
    console.error('usage: weak-assertion-ratchet.mjs check [--previous <path>] | refresh | init');
    return 2;
  }

  const baseline = readBaseline(baselinePath);
  const { grown, shrunk } = diffCounts(current, baseline);
  let failed = false;

  if (args.previous) {
    const prevBaseline = readBaseline(args.previous);
    const baselineGrowth = diffCounts(baseline, prevBaseline).grown;
    if (baselineGrowth.length > 0) {
      failed = true;
      console.error(`${BASELINE_REL} grew relative to merge base:`);
      for (const g of baselineGrowth) console.error(`  + ${g.file}: ${g.prev} -> ${g.count}`);
    }
  }

  if (grown.length > 0) {
    failed = true;
    console.error(`weak assertions increased in ${grown.length} file(s) under the measured folders:`);
    for (const g of grown) console.error(`  + ${g.file}: ${g.prev} -> ${g.count}`);
    console.error('Prefer exact assertions (toBe, toEqual, toMatchObject) over toBeTruthy/toBeDefined/not.toThrow/not.toBeNull.');
  }

  if (failed) return 1;

  if (shrunk.length > 0) {
    console.log(`weak-assertions ok (total ${totalCount(current)}; ${shrunk.length} file(s) below baseline — run ./scripts/dev.sh weak-assertions-refresh to lock in gains)`);
  } else {
    console.log(`weak-assertions ok (${totalCount(current)} across ${Object.keys(current).length} files)`);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
