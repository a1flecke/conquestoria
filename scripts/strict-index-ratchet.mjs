#!/usr/bin/env node
// #1975: a per-file, shrink-only ratchet for `noUncheckedIndexedAccess`.
//
// `state.civilizations[id]` types as `Civilization` even when `id` names a pirate, a minor civ or a stale id; a write
// built on that read injected a partial civilization that crashed later readers (910d95e6a). The compiler option makes
// every such read `T | undefined`, but `src` had 1,361 errors under it in 206 files, so it cannot simply be turned on.
// `tsconfig.strict-index.json` turns it on for `src`, and this script holds the debt still:
//
//   diagnostics   errors under tsconfig.strict-index.json, per file. Any increase fails, in a clean file or in one that
//                 already has debt; the checks are per file, so fixing one file cannot pay for new debt in another.
//   suppressions  indexed accesses silenced with `x[i]!` or `x[i] as T` (not `as const`), per file. Ratcheted the same
//                 way, so the error cannot be traded for an unchecked assertion. Handle the missing case instead
//                 (`?? fallback`, a guard, or `getMajorCiv`/`requireMajorCiv` from src/systems/civilization-liveness.ts).
//
// Modes:
//   check [--previous <baseline at the merge base>]
//            Exit 1 when a file has more of either than scripts/data/strict-index-baseline.json lists, when an entry is
//            stale (the file has fewer: lower it, which is how the debt falls), or, with --previous, when the baseline
//            raised an entry or added a file against the merge base.
//   refresh  Rewrite the baseline from the tree, lowering and dropping entries only. A file that has more than its
//            entry is refused and reported; there is no way to raise an entry short of editing the JSON, which
//            `check --previous` rejects in CI.
//
// Once a layer is clean, #2056 F2 turns the option on for it through project references, and the entries go.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT = resolve(ROOT, 'tsconfig.strict-index.json');
const BASELINE = resolve(ROOT, 'scripts/data/strict-index-baseline.json');

const toKey = (root, fileName) => relative(root, fileName).split(sep).join('/');

function isIndexedAccess(node) {
  let inner = node;
  while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
  return ts.isElementAccessExpression(inner);
}

function isConstAssertion(node) {
  return ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) && node.type.typeName.text === 'const';
}

/** `x[i]!`, `(x[i])!`, `x[i] as T` and `<T>x[i]` in one source file, never `as const`. */
export function countSuppressions(sourceFile) {
  let count = 0;
  const visit = node => {
    if (ts.isNonNullExpression(node) && isIndexedAccess(node.expression)) count++;
    else if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && !isConstAssertion(node) && isIndexedAccess(node.expression)) count++;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return count;
}

/**
 * Per-file counts under the given project, keyed by path relative to `root`; files with neither are left out.
 * Diagnostics are also returned as `messages` so a failing check can show where the new ones may be.
 */
export function measureStrictIndexDetailed(project = PROJECT, root = ROOT) {
  const parsed = ts.getParsedCommandLineOfConfigFile(project, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: d => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
  });
  if (!parsed) throw new Error(`cannot read ${project}`);
  if (parsed.errors.length) throw new Error(parsed.errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: { ...parsed.options, noEmit: true, incremental: false } });
  const files = {};
  const messages = {};
  const entry = key => (files[key] ??= { diagnostics: 0, suppressions: 0 });
  for (const d of ts.getPreEmitDiagnostics(program)) {
    if (!d.file) throw new Error(`project-level diagnostic: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`);
    const key = toKey(root, d.file.fileName);
    entry(key).diagnostics++;
    const { line, character } = d.file.getLineAndCharacterOfPosition(d.start ?? 0);
    (messages[key] ??= []).push(`${key}:${line + 1}:${character + 1} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
  }
  const roots = new Set(parsed.fileNames.map(f => resolve(f)));
  for (const sourceFile of program.getSourceFiles()) {
    if (!roots.has(resolve(sourceFile.fileName))) continue;
    const n = countSuppressions(sourceFile);
    if (n) entry(toKey(root, sourceFile.fileName)).suppressions += n;
  }
  const sorted = Object.fromEntries(Object.keys(files).sort().map(k => [k, files[k]]));
  return { files: sorted, messages };
}

export function measureStrictIndex(project = PROJECT, root = ROOT) {
  return measureStrictIndexDetailed(project, root).files;
}

const ZERO = { diagnostics: 0, suppressions: 0 };
const KINDS = [
  ['diagnostics', 'unchecked-index error', 'unchecked-index errors'],
  ['suppressions', 'suppressed indexed access (! or as)', 'suppressed indexed accesses (! or as)'],
];
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** Every way `current` and `baseline` (and, given, the merge base's baseline) disagree; empty when they agree. */
export function ratchetProblems(current, baseline, previous) {
  const problems = [];
  const names = [...new Set([...Object.keys(current), ...Object.keys(baseline)])].sort();
  for (const name of names) {
    const now = current[name] ?? ZERO;
    const listed = baseline[name] ?? ZERO;
    for (const [kind, one, many] of KINDS) {
      if (now[kind] > listed[kind]) {
        problems.push(`${name}: ${plural(now[kind], one, many)}, baseline ${listed[kind]}; handle the missing case (a guard, \`?? fallback\`, getMajorCiv/requireMajorCiv) instead of adding one`);
      } else if (now[kind] < listed[kind]) {
        problems.push(`${name}: baseline lists ${plural(listed[kind], one, many)}, the file has ${now[kind]}; run ./scripts/dev.sh strict-index-refresh to record the gain`);
      }
    }
  }
  if (previous) {
    for (const name of Object.keys(baseline).sort()) {
      const was = previous[name] ?? ZERO;
      for (const [kind, , many] of KINDS) {
        if (baseline[name][kind] > was[kind]) {
          problems.push(`${name}: the baseline raised ${many} from ${was[kind]} to ${baseline[name][kind]} against the merge base; the baseline only shrinks`);
        }
      }
    }
  }
  return problems;
}

/** The baseline lowered to `current`; a file with more than its entry (or not listed) is refused, never admitted. */
export function refreshBaseline(current, baseline) {
  const next = {};
  const refused = [];
  for (const name of Object.keys(current).sort()) {
    const listed = baseline[name] ?? ZERO;
    if (KINDS.some(([kind]) => current[name][kind] > listed[kind])) {
      refused.push(`${name}: has ${current[name].diagnostics} errors and ${current[name].suppressions} suppressions, baseline ${listed.diagnostics} and ${listed.suppressions}`);
      if (baseline[name]) next[name] = baseline[name];
      continue;
    }
    next[name] = current[name];
  }
  return { baseline: next, refused };
}

const readBaseline = path => JSON.parse(readFileSync(path, 'utf8')).files;
const writeBaseline = files => writeFileSync(BASELINE, `${JSON.stringify({ issue: 1975, project: 'tsconfig.strict-index.json', files }, null, 2)}\n`);

function previousFromMergeBase() {
  try {
    const base = execFileSync('git', ['-C', ROOT, 'merge-base', 'HEAD', 'origin/main'], { encoding: 'utf8' }).trim();
    return JSON.parse(execFileSync('git', ['-C', ROOT, 'show', `${base}:scripts/data/strict-index-baseline.json`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).files;
  } catch {
    return undefined; // no origin/main, or the baseline does not exist at the merge base yet (the PR that adds it)
  }
}

function main(argv) {
  const [mode, ...rest] = argv;
  if (mode === 'refresh') {
    const { baseline, refused } = refreshBaseline(measureStrictIndex(), readBaseline(BASELINE));
    writeBaseline(baseline);
    for (const line of refused) console.error(`refused: ${line}`);
    console.log(`wrote ${relative(ROOT, BASELINE)}`);
    return refused.length ? 1 : 0;
  }
  if (mode !== 'check') {
    console.error('usage: strict-index-ratchet.mjs check [--previous <baseline.json>] | refresh');
    return 2;
  }
  const at = rest.indexOf('--previous');
  const previous = at >= 0 ? readBaseline(rest[at + 1]) : previousFromMergeBase();
  const { files, messages } = measureStrictIndexDetailed();
  const baseline = readBaseline(BASELINE);
  const problems = ratchetProblems(files, baseline, previous);
  for (const problem of problems) {
    console.error(problem);
    const name = problem.slice(0, problem.indexOf(':'));
    if (problem.includes('unchecked-index error') && !problem.includes('baseline lists') && messages[name]) {
      for (const line of messages[name]) console.error(`    ${line}`);
    }
  }
  if (problems.length) return 1;
  const sum = kind => Object.values(files).reduce((n, f) => n + f[kind], 0);
  console.log(`strict-index: ${sum('diagnostics')} unchecked-index errors and ${sum('suppressions')} suppressed accesses in ${Object.keys(files).length} files, matching ${relative(ROOT, BASELINE)}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
