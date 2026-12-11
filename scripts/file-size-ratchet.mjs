#!/usr/bin/env node
// #1978: a two-way size ratchet for large source files.
//
// `scripts/data/file-size-baseline.json` records the line count of every `src/**/*.{ts,tsx}` file over
// LARGE_FILE_LINES. Without a ratchet the files #1879 decomposed regrow quietly (`basic-ai.ts` grew 170 lines and
// `city-panel.ts` 256 in two months before it). Two modes:
//
//   check    Exit 1 when a listed file grew more than GROWTH_ALLOWANCE lines past its baseline, a file crossed
//            LARGE_FILE_LINES without being listed, or an entry is stale: its file shrank more than
//            SHRINK_ALLOWANCE lines (record the gain), fell under the threshold, or no longer exists. Read-only;
//            `tests/scripts/file-size-ratchet.test.ts` runs the same check in the ordinary suite.
//   refresh  Rewrite the baseline from the working tree. Growth then shows up as a reviewed baseline diff in the
//            same PR; prefer splitting the file.
//
// Line count is `wc -l` (newline characters). This gates growth only; what a module should own is still judged by
// reading (docs/maintainability-audit.md).

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LARGE_FILE_LINES = 1000;
export const GROWTH_ALLOWANCE = 25;
export const SHRINK_ALLOWANCE = 25;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = resolve(ROOT, 'scripts/data/file-size-baseline.json');

export function countLines(text) {
  let lines = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines;
}

/** Line counts of every src/**\/*.{ts,tsx} file, keyed by repo-relative path. */
export function measureSourceFiles(root = ROOT) {
  const sizes = {};
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile() && /\.tsx?$/.test(entry.name)) {
        sizes[relative(root, absolute).split('\\').join('/')] = countLines(readFileSync(absolute, 'utf8'));
      }
    }
  };
  walk(join(root, 'src'));
  return sizes;
}

/** The baseline the current sizes call for: every file over the threshold, sorted by path. */
export function baselineFor(sizes) {
  const files = {};
  for (const path of Object.keys(sizes).sort()) if (sizes[path] > LARGE_FILE_LINES) files[path] = sizes[path];
  return { threshold: LARGE_FILE_LINES, growthAllowance: GROWTH_ALLOWANCE, shrinkAllowance: SHRINK_ALLOWANCE, files };
}

/** Every way the sizes disagree with the baseline; empty when the ratchet holds. */
export function ratchetProblems(sizes, baseline) {
  const problems = [];
  const listed = baseline.files ?? {};
  for (const [path, lines] of Object.entries(sizes).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const recorded = listed[path];
    if (recorded === undefined) {
      if (lines > LARGE_FILE_LINES) {
        problems.push(`${path}: ${lines} lines crosses the ${LARGE_FILE_LINES}-line threshold and is not in the baseline; split it, or refresh the baseline and say why in the PR`);
      }
      continue;
    }
    if (lines > recorded + GROWTH_ALLOWANCE) {
      problems.push(`${path}: grew to ${lines} lines, ${lines - recorded} past its baseline of ${recorded} (allowance ${GROWTH_ALLOWANCE}); split it, or refresh the baseline and say why in the PR`);
    } else if (lines <= LARGE_FILE_LINES) {
      problems.push(`${path}: now ${lines} lines, under the threshold; refresh the baseline to drop it`);
    } else if (lines < recorded - SHRINK_ALLOWANCE) {
      problems.push(`${path}: shrank to ${lines} lines from a baseline of ${recorded}; refresh the baseline to record it`);
    }
  }
  for (const path of Object.keys(listed).sort()) {
    if (!(path in sizes)) problems.push(`${path}: in the baseline but no longer exists; refresh the baseline`);
  }
  return problems;
}

function main(mode) {
  const sizes = measureSourceFiles();
  if (mode === 'refresh') {
    writeFileSync(BASELINE, `${JSON.stringify(baselineFor(sizes), null, 2)}\n`);
    console.log(`wrote ${relative(ROOT, BASELINE)}`);
    return 0;
  }
  if (mode !== 'check') {
    console.error('usage: file-size-ratchet.mjs check|refresh');
    return 2;
  }
  const problems = ratchetProblems(sizes, JSON.parse(readFileSync(BASELINE, 'utf8')));
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) {
    console.error('Refresh with ./scripts/dev.sh file-size-refresh after splitting or accepting the change.');
    return 1;
  }
  console.log(`file sizes match ${relative(ROOT, BASELINE)}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv[2]));
}
