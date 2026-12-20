#!/usr/bin/env node
// #1975: the normal build checks source and tests. Additionally reject indexed
// assertions in production even when they make the compiler accept an unsafe read.
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const PROJECT = resolve(ROOT, 'tsconfig.strict-index.json');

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
export function countSuppressions(sourceFile, onFinding = () => {}) {
  let count = 0;
  const visit = node => {
    const assertion = ts.isNonNullExpression(node)
      || ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && !isConstAssertion(node));
    if (assertion && isIndexedAccess(node.expression)) {
      count++;
      onFinding(node);
    }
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
  if (!parsed.options.noUncheckedIndexedAccess || !parsed.options.strict || parsed.options.strictNullChecks === false) {
    throw new Error('Strict indexed access and strict null checks must be enabled');
  }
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
    const n = countSuppressions(sourceFile, node => {
      const start = node.getStart(sourceFile);
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(start);
      const key = toKey(root, sourceFile.fileName);
      (messages[key] ??= []).push(`${key}:${line + 1}:${character + 1} suppressed indexed access`);
    });
    if (n) entry(toKey(root, sourceFile.fileName)).suppressions += n;
  }
  return { files, messages };
}

export function measureStrictIndex(project = PROJECT, root = ROOT) {
  return measureStrictIndexDetailed(project, root).files;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== 'check') {
    console.error('usage: strict-index-ratchet.mjs check');
    process.exitCode = 2;
  } else {
    const { messages } = measureStrictIndexDetailed();
    for (const key of Object.keys(messages).sort()) {
      for (const message of messages[key]) console.error(message);
      process.exitCode = 1;
    }
    if (!process.exitCode) console.log('strict-index: no unchecked reads or suppressed indexed accesses in src');
  }
}
