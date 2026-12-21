#!/usr/bin/env node
// #1982: shrink-only dead-code, unused-dependency, and unused-export ratchet backed by knip.
//
// `scripts/data/knip-baseline.json` records pre-existing knip findings as stable, line-independent keys.
// Modes:
//   check [--previous <baseline.json>] [--cwd <dir>]
//            Exit 1 if knip reports any finding not in the baseline, or (with --previous) if the baseline
//            itself gained any key relative to the merge base. Resolved baseline items are allowed and
//            noted so concurrent cleanup PRs are not broken.
//   refresh [--cwd <dir>]
//            Prune resolved items from scripts/data/knip-baseline.json; refuses to add new items.
//   init [--cwd <dir>]
//            Record the current tree's findings as scripts/data/knip-baseline.json.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_REL = 'scripts/data/knip-baseline.json';
export const BASELINE_VERSION = 1;

const toPosix = (p) => String(p).split('\\').join('/');

function collectNamedItems(list) {
  if (!Array.isArray(list)) return [];
  const names = [];
  for (const item of list) {
    if (typeof item === 'string') names.push(item);
    else if (item && typeof item.name === 'string') names.push(item.name);
  }
  return names;
}

function collectMemberItems(members) {
  const keys = [];
  if (!members) return keys;
  if (Array.isArray(members)) {
    for (const item of members) {
      if (item && typeof item.name === 'string') {
        const parent = typeof item.parent === 'string' ? `${item.parent}.` : '';
        keys.push(`${parent}${item.name}`);
      }
    }
    return keys;
  }
  if (typeof members === 'object') {
    for (const [parent, entries] of Object.entries(members)) {
      for (const name of collectNamedItems(entries)) {
        keys.push(`${parent}.${name}`);
      }
    }
  }
  return keys;
}

/** Convert knip's JSON reporter payload into a deterministic sorted array of stable keys. */
export function normalizeKnipReport(report) {
  const keys = new Set();
  for (const file of report.files ?? []) {
    if (typeof file === 'string') keys.add(`file:${toPosix(file)}`);
  }
  for (const issue of report.issues ?? []) {
    const file = toPosix(issue.file ?? '');
    for (const name of collectNamedItems(issue.files)) keys.add(`file:${toPosix(name)}`);
    for (const name of collectNamedItems(issue.dependencies)) keys.add(`dependency:${name}`);
    for (const name of collectNamedItems(issue.devDependencies)) keys.add(`devDependency:${name}`);
    for (const name of collectNamedItems(issue.optionalPeerDependencies)) keys.add(`optionalPeerDependency:${name}`);
    for (const name of collectNamedItems(issue.unlisted)) keys.add(`unlisted:${name}`);
    for (const name of collectNamedItems(issue.unresolved)) keys.add(`unresolved:${file}:${name}`);
    for (const name of collectNamedItems(issue.binaries)) keys.add(`binary:${file}:${name}`);
    for (const name of collectNamedItems(issue.exports)) keys.add(`export:${file}:${name}`);
    for (const name of collectNamedItems(issue.types)) keys.add(`type:${file}:${name}`);
    for (const member of collectMemberItems(issue.enumMembers)) keys.add(`enumMember:${file}:${member}`);
    for (const member of collectMemberItems(issue.namespaceMembers)) keys.add(`namespaceMember:${file}:${member}`);
    for (const group of issue.duplicates ?? []) {
      const names = collectNamedItems(group).sort();
      if (names.length > 0) keys.add(`duplicate:${file}:${names.join('|')}`);
    }
  }
  return [...keys].sort();
}

export function runKnip(cwd = ROOT) {
  const stdout = execFileSync('yarn', ['knip', '--no-exit-code', '--reporter', 'json'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('knip produced empty JSON output');
  return JSON.parse(trimmed);
}

export function diffAgainstBaseline(currentKeys, baselineKeys) {
  const baseSet = new Set(baselineKeys);
  const currSet = new Set(currentKeys);
  const added = currentKeys.filter((k) => !baseSet.has(k));
  const resolved = baselineKeys.filter((k) => !currSet.has(k));
  return { added, resolved };
}

function readBaseline(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  return Array.isArray(data.issues) ? [...data.issues].sort() : [];
}

function writeBaseline(path, issues) {
  const payload = { version: BASELINE_VERSION, issues: [...new Set(issues)].sort() };
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`);
}

function parseArgs(argv) {
  const mode = argv[0];
  let previous = null;
  let cwd = ROOT;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--previous' && argv[i + 1]) {
      previous = resolve(argv[++i]);
    } else if (argv[i] === '--cwd' && argv[i + 1]) {
      cwd = resolve(argv[++i]);
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  return { mode, previous, cwd };
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    console.error('usage: knip-ratchet.mjs check [--previous <path>] | refresh | init');
    return 2;
  }

  const { mode, previous, cwd } = args;
  const baselinePath = resolve(cwd, BASELINE_REL);
  const currentKeys = normalizeKnipReport(runKnip(cwd));

  if (mode === 'init') {
    writeBaseline(baselinePath, currentKeys);
    console.log(`wrote ${relative(cwd, baselinePath)} (${currentKeys.length} baseline entries)`);
    return 0;
  }

  if (mode === 'refresh') {
    const baselineKeys = readBaseline(baselinePath);
    const { added, resolved } = diffAgainstBaseline(currentKeys, baselineKeys);
    if (added.length > 0) {
      console.error(`knip refresh refused: ${added.length} new finding(s) not in ${BASELINE_REL}:`);
      for (const key of added) console.error(`  + ${key}`);
      return 1;
    }
    writeBaseline(baselinePath, currentKeys);
    console.log(`pruned ${resolved.length} resolved entry(ies); ${currentKeys.length} remain in ${BASELINE_REL}`);
    return 0;
  }

  if (mode !== 'check') {
    console.error('usage: knip-ratchet.mjs check [--previous <path>] | refresh | init');
    return 2;
  }

  const baselineKeys = readBaseline(baselinePath);
  const { added, resolved } = diffAgainstBaseline(currentKeys, baselineKeys);
  let failed = false;

  if (previous) {
    const previousKeys = readBaseline(previous);
    const baselineGrowth = diffAgainstBaseline(baselineKeys, previousKeys).added;
    if (baselineGrowth.length > 0) {
      failed = true;
      console.error(`${BASELINE_REL} grew by ${baselineGrowth.length} entry(ies) compared to merge base:`);
      for (const key of baselineGrowth) console.error(`  + ${key}`);
    }
  }

  if (added.length > 0) {
    failed = true;
    console.error(`knip found ${added.length} new unused file/export/type/dependency finding(s):`);
    for (const key of added) console.error(`  + ${key}`);
    console.error('Remove the dead code/export/dependency, or add a justified entry point in knip.json.');
  }

  if (failed) return 1;

  if (resolved.length > 0) {
    console.log(`knip ok (${currentKeys.length} tracked; ${resolved.length} baseline entry(ies) resolved — run ./scripts/dev.sh knip-refresh to shrink)`);
  } else {
    console.log(`knip ok (${currentKeys.length} baseline entries)`);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
