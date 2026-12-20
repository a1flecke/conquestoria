#!/usr/bin/env node
// #1976: a shrink-only ratchet toward an immutable `GameState`.
//
// Immutable turn processing used to rest on a regex over `state.(cities|units|civilizations)[…] =`, which an alias or
// `Object.assign` walks past. The fix is the type: every domain type reachable from `GameState` is declared `readonly`
// all the way down, and the one writable form is an owned `Draft` (`src/core/types/immutability.ts`). The domain is
// converted one type at a time in the normal build, so this script holds the rest still:
//
//   writable   members reachable from `GameState` that can still be written in place, per declaring type: a property
//              without `readonly`, a mutable array, tuple, `Map` or `Set`, or an index signature without `readonly`.
//              Any increase fails, so a converted type cannot slide back and a new field must be `readonly`.
//   casts      `as Draft<…>` / `<Draft<…>>` anywhere in `src`. Always zero: a draft comes from `draftOf` or a
//              constructor, never from asserting writable access onto state you do not own.
//
// Modes:
//   check [--previous <baseline at the merge base>]
//            Exit 1 on growth, on a stale entry (fewer than listed: lower it, which is how the work is recorded), on any
//            cast, or, with --previous, when the baseline raised or added an entry against the merge base.
//   refresh  Rewrite the baseline from the tree, lowering and dropping entries only; growth is refused and reported.

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = resolve(ROOT, 'scripts/data/immutable-state-baseline.json');
const ENTRY = 'src/core/types.ts';
const ROOT_TYPE = 'GameState';
const DRAFT_MODULE = 'src/core/types/immutability.ts';

const toKey = (root, fileName) => relative(root, fileName).split(sep).join('/');

function hasReadonlyModifier(declaration) {
  return ts.canHaveModifiers(declaration)
    && (ts.getModifiers(declaration) ?? []).some(m => m.kind === ts.SyntaxKind.ReadonlyKeyword);
}

/** The named interface, class or type alias a member is declared in, or a source location for an anonymous literal. */
function ownerOf(declaration, root) {
  for (let node = declaration.parent; node; node = node.parent) {
    if ((ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name) {
      return `${toKey(root, node.getSourceFile().fileName)}#${node.name.text}`;
    }
  }
  const file = declaration.getSourceFile();
  const { line } = file.getLineAndCharacterOfPosition(declaration.getStart());
  return `${toKey(root, file.fileName)}#<literal@${line + 1}>`;
}

function symbolName(type) {
  return (type.aliasSymbol ?? type.symbol)?.getName();
}

/**
 * Writable members reachable from `rootType` in the program built from `entry`, grouped by owner; each member is
 * reported once. Every member is also returned in `members`, so a failing check can name what grew.
 */
export function measureWritableDetailed(entry = resolve(ROOT, ENTRY), rootType = ROOT_TYPE, root = ROOT, options) {
  const compilerOptions = options ?? readCompilerOptions(root);
  const program = ts.createProgram({ rootNames: [entry], options: { ...compilerOptions, noEmit: true, incremental: false } });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(entry);
  if (!source) throw new Error(`cannot read ${entry}`);
  const rootSymbol = checker.getExportsOfModule(checker.getSymbolAtLocation(source)).find(s => s.getName() === rootType);
  if (!rootSymbol) throw new Error(`${entry} exports no ${rootType}`);

  const members = {};
  const report = (owner, label) => (members[owner] ??= new Set()).add(label);
  const seen = new Set();

  const visit = (type, via) => {
    if (seen.has(type)) return;
    seen.add(type);
    if (type.isUnionOrIntersection()) {
      for (const part of type.types) visit(part, via);
      return;
    }
    if (!(type.flags & ts.TypeFlags.Object)) return;
    if (checker.getSignaturesOfType(type, ts.SignatureKind.Call).length) return;
    const name = symbolName(type);
    const declaredIn = (type.symbol?.getDeclarations() ?? []).map(d => d.getSourceFile());
    // Record, Partial and Readonly are mapped types declared in the library, but their members are this repository's.
    const fromLibrary = !(type.objectFlags & ts.ObjectFlags.Mapped) && declaredIn.length > 0 && declaredIn.every(f => program.isSourceFileDefaultLibrary(f) || program.isSourceFileFromExternalLibrary(f));
    if (checker.isTupleType(type)) {
      if (!type.target.readonly) report(via.owner, `${via.label} (mutable tuple)`);
      for (const element of checker.getTypeArguments(type)) visit(element, via);
      return;
    }
    if (checker.isArrayType(type)) {
      if (name === 'Array') report(via.owner, `${via.label} (mutable array)`);
      for (const element of checker.getTypeArguments(type)) visit(element, via);
      return;
    }
    if (name === 'Map' || name === 'Set' || name === 'ReadonlyMap' || name === 'ReadonlySet') {
      if (name === 'Map' || name === 'Set') report(via.owner, `${via.label} (mutable ${name})`);
      for (const argument of checker.getTypeArguments(type)) visit(argument, via);
      return;
    }
    if (fromLibrary) return; // Date and other platform types are values, not state this repository declares
    for (const info of checker.getIndexInfosOfType(type)) {
      const owner = info.declaration ? ownerOf(info.declaration, root) : via.owner;
      if (!info.isReadonly) report(owner, `${info.declaration ? '[index]' : `${via.label}[index]`} (writable index signature)`);
      visit(info.type, { owner, label: `${via.label}[]` });
    }
    for (const property of checker.getPropertiesOfType(type)) {
      const declarations = property.getDeclarations() ?? [];
      const declaration = declarations[0];
      if (declaration && (ts.isMethodSignature(declaration) || ts.isMethodDeclaration(declaration))) continue;
      const owner = declaration ? ownerOf(declaration, root) : via.owner;
      const readonly = declarations.length > 0 && declarations.every(d => hasReadonlyModifier(d) || ts.isGetAccessorDeclaration(d))
        || (property.flags & ts.SymbolFlags.Transient && property.links?.checkFlags & 8 /* CheckFlags.Readonly */);
      if (!readonly) report(owner, property.getName());
      visit(checker.getTypeOfSymbol(property), { owner, label: property.getName() });
    }
  };
  visit(checker.getDeclaredTypeOfSymbol(rootSymbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(rootSymbol) : rootSymbol), {
    owner: `${toKey(root, entry)}#${rootType}`,
    label: rootType,
  });

  const files = {};
  const listed = {};
  for (const owner of Object.keys(members).sort()) {
    files[owner] = { writable: members[owner].size };
    listed[owner] = [...members[owner]].sort();
  }
  return { files, members: listed };
}

export function measureWritable(...args) {
  return measureWritableDetailed(...args).files;
}

function readCompilerOptions(root) {
  const parsed = ts.getParsedCommandLineOfConfigFile(resolve(root, 'tsconfig.json'), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: d => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
  });
  if (!parsed) throw new Error('cannot read tsconfig.json');
  return parsed.options;
}

function isDraftType(node) {
  return ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && node.typeName.text === 'Draft';
}

/** `x as Draft<…>` and `<Draft<…>>x` in one source file. */
export function countDraftCasts(sourceFile) {
  let count = 0;
  const visit = node => {
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && isDraftType(node.type)) count++;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return count;
}

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) yield path;
  }
}

/** Every cast to `Draft` under `src`, keyed by file; the draft module itself is exempt (it has none either). */
export function findDraftCasts(root = ROOT) {
  const casts = {};
  for (const path of sourceFiles(resolve(root, 'src'))) {
    const key = toKey(root, path);
    if (key === DRAFT_MODULE) continue;
    const text = readFileSync(path, 'utf8');
    if (!text.includes('Draft')) continue;
    const n = countDraftCasts(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
    if (n) casts[key] = n;
  }
  return casts;
}

const ZERO = { writable: 0 };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** Every way `current` and `baseline` (and, given, the merge base's baseline) disagree; empty when they agree. */
export function ratchetProblems(current, baseline, previous) {
  const problems = [];
  for (const name of [...new Set([...Object.keys(current), ...Object.keys(baseline)])].sort()) {
    const now = (current[name] ?? ZERO).writable;
    const listed = (baseline[name] ?? ZERO).writable;
    if (now > listed) {
      problems.push(`${name}: ${plural(now, 'writable member', 'writable members')}, baseline ${listed}; declare the new member \`readonly\` (arrays \`readonly T[]\`, maps \`ReadonlyMap\`), and write through a Draft you own`);
    } else if (now < listed) {
      problems.push(`${name}: baseline lists ${plural(listed, 'writable member', 'writable members')}, the type has ${now}; run ./scripts/dev.sh immutable-state-refresh to record the gain`);
    }
  }
  if (previous) {
    for (const name of Object.keys(baseline).sort()) {
      const was = (previous[name] ?? ZERO).writable;
      if (baseline[name].writable > was) {
        problems.push(`${name}: the baseline raised writable members from ${was} to ${baseline[name].writable} against the merge base; the baseline only shrinks`);
      }
    }
  }
  return problems;
}

/** The baseline lowered to `current`; an owner with more than its entry (or not listed) is refused, never admitted. */
export function refreshBaseline(current, baseline) {
  const next = {};
  const refused = [];
  for (const name of Object.keys(current).sort()) {
    const listed = baseline[name] ?? ZERO;
    if (current[name].writable > listed.writable) {
      refused.push(`${name}: has ${current[name].writable} writable members, baseline ${listed.writable}`);
      if (baseline[name]) next[name] = baseline[name];
      continue;
    }
    next[name] = current[name];
  }
  return { baseline: next, refused };
}

const readBaseline = path => JSON.parse(readFileSync(path, 'utf8')).files;
const writeBaseline = files => writeFileSync(BASELINE, `${JSON.stringify({ issue: 1976, root: `${ENTRY}#${ROOT_TYPE}`, files }, null, 2)}\n`);

function previousFromMergeBase() {
  try {
    const base = execFileSync('git', ['-C', ROOT, 'merge-base', 'HEAD', 'origin/main'], { encoding: 'utf8' }).trim();
    return JSON.parse(execFileSync('git', ['-C', ROOT, 'show', `${base}:scripts/data/immutable-state-baseline.json`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).files;
  } catch {
    return undefined; // no origin/main, or the baseline does not exist at the merge base yet (the PR that adds it)
  }
}

function main(argv) {
  const [mode, ...rest] = argv;
  if (mode === 'init') {
    // Only for the PR that introduces the ratchet: once the baseline exists, entries only shrink (refresh).
    try { readFileSync(BASELINE); console.error(`${relative(ROOT, BASELINE)} exists; use refresh`); return 1; } catch { /* absent */ }
    writeBaseline(measureWritable());
    console.log(`wrote ${relative(ROOT, BASELINE)}`);
    return 0;
  }
  if (mode === 'refresh') {
    const { baseline, refused } = refreshBaseline(measureWritable(), readBaseline(BASELINE));
    writeBaseline(baseline);
    for (const line of refused) console.error(`refused: ${line}`);
    console.log(`wrote ${relative(ROOT, BASELINE)}`);
    return refused.length ? 1 : 0;
  }
  if (mode !== 'check') {
    console.error('usage: immutable-state-ratchet.mjs check [--previous <baseline.json>] | refresh');
    return 2;
  }
  const at = rest.indexOf('--previous');
  const previous = at >= 0 ? readBaseline(rest[at + 1]) : previousFromMergeBase();
  const { files, members } = measureWritableDetailed();
  const problems = ratchetProblems(files, readBaseline(BASELINE), previous);
  for (const [file, n] of Object.entries(findDraftCasts())) {
    problems.push(`${file}: ${plural(n, 'cast', 'casts')} to Draft; take an owned copy with draftOf(value) instead of asserting writable access`);
  }
  for (const problem of problems) {
    console.error(problem);
    const name = problem.slice(0, problem.indexOf(': '));
    if (problem.includes(', baseline ') && members[name]) console.error(`    writable: ${members[name].join(', ')}`);
  }
  if (problems.length) return 1;
  const total = Object.values(files).reduce((n, f) => n + f.writable, 0);
  console.log(`immutable-state: ${total} writable members in ${Object.keys(files).length} types reachable from ${ROOT_TYPE}, matching ${relative(ROOT, BASELINE)}; no casts to Draft`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
