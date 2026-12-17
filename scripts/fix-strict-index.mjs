// Deterministic, opt-in migration of required indexed reads. Never run as a build step.
// Review every diff for keys that may legitimately be missing before committing.
import { readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { layersOf } from '../architecture/layers.mjs';

const root = resolve(import.meta.dirname, '..');
const config = ts.getParsedCommandLineOfConfigFile(resolve(root, 'tsconfig.strict-index.json'), {}, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw Error(String(d.messageText)); },
});
if (config.errors.length || !config.options.noUncheckedIndexedAccess) throw Error('Invalid strict index project');

function indexed(node) {
  return node && ts.isElementAccessExpression(node) && !ts.isOptionalChain(node);
}

// Only follow local constants. Reassigned names, compound expressions, tuple
// destructuring and policy decisions about optional values need human review.
function origin(node, checker) {
  if (indexed(node)) return node;
  if (!ts.isIdentifier(node)) return;
  const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
  if (decl && ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const)
    && indexed(decl.initializer)) return decl.initializer;
}

function collect(source, errors, checker) {
  const edits = new Map();
  function edit(node, replacement) {
    edits.set(node, { start: node.getStart(source), end: node.end, replacement });
  }
  function requireRead(node) {
    if (!node || ts.isOptionalChain(node) || node.parent.expression === node && ts.isCallExpression(node.parent)) return;
    const text = node.expression.getText(source);
    const key = node.argumentExpression.getText(source);
    if (ts.isBinaryExpression(node.parent) && node.parent.left === node
      && ts.isAssignmentOperator(node.parent.operatorToken.kind)) return;
    if (ts.isArrayLiteralExpression(node.parent) && ts.isBinaryExpression(node.parent.parent)
      && node.parent.parent.left === node.parent) return;
    if (!checker.getTypeAtLocation(node).isUnion() || !checker.getTypeAtLocation(node).types.some(t => t.flags & ts.TypeFlags.Undefined)) return;
    edit(node, `requireIndex(${text}, ${key})`);
  }
  function required(node) {
    if (!node) return;
    node = ts.skipParentheses(node);
    if (ts.isConditionalExpression(node)) {
      required(node.whenTrue);
      required(node.whenFalse);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      required(node.right);
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isSpreadAssignment(prop)) requireRead(origin(prop.expression, checker));
        if (ts.isPropertyAssignment(prop) && ts.isComputedPropertyName(prop.name)
          && ts.isObjectLiteralExpression(prop.initializer)) required(prop.initializer);
      }
    } else if (ts.isIdentifier(node)) {
      const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (decl && ts.isBindingElement(decl)) {
        const binding = decl.parent.parent;
        if (ts.isVariableDeclaration(binding)) {
          if (indexed(binding.initializer)) requireRead(binding.initializer);
          const loop = binding.parent.parent;
          if (ts.isForOfStatement(loop) && ts.isArrayLiteralExpression(loop.expression)) {
            edit(loop.expression, loop.expression.getText(source) + ' as const');
          }
        }
      }
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer && ts.isConditionalExpression(decl.initializer)) {
        required(decl.initializer);
      } else requireRead(origin(node, checker));
    } else requireRead(origin(node, checker));
  }
  function visit(node) {
    if (ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      const value = ts.skipParentheses(node.expression);
      if (ts.isElementAccessExpression(value) && (!node.type || node.type.getText(source) !== 'const')) {
        edit(node, node.expression.getText(source));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  for (const d of errors) {
    if (![18048, 2532, 2538, 2345, 2322, 2488, 2769, 2722, 2418, 2339].includes(d.code)) continue;
    const end = d.start + d.length;
    let node = ts.getTokenAtPosition(source, d.start);
    while (node.parent && node.parent.end <= end && node.parent.getStart(source) === d.start) node = node.parent;
    if (node.end !== end) continue;
    if (ts.isReturnStatement(node.parent)) {
      required(node.parent.expression);
    } else if (ts.isBindingElement(node.parent)) {
      required(node);
    } else if (d.code === 2322 && ts.isArrayLiteralExpression(node.parent) && ts.isBinaryExpression(node.parent.parent)
      && node.parent === node.parent.parent.left && ts.isArrayLiteralExpression(node.parent.parent.right)) {
      required(node.parent.parent.right.elements[node.parent.elements.indexOf(node)]);
    } else if (d.code === 2322 && ts.isBinaryExpression(node.parent) && node.parent.left === node
      && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      required(node.parent.right);
    } else if (d.code === 2322 && ts.isVariableDeclaration(node.parent) && node.parent.name === node) {
      required(node.parent.initializer);
    } else if (d.code === 2322 && ts.isPropertyAssignment(node.parent) && node.parent.name === node) {
      required(node.parent.initializer);
    } else {
      required(node);
    }
  }
  return [...edits.values()].sort((a, b) => b.start - a.start || a.end - b.end);
}

function migrate() {
  const changes = new Map();
  const host = ts.createCompilerHost(config.options);
  const original = host.getSourceFile;
  host.getSourceFile = (path, version, ...args) => changes.has(path)
    ? ts.createSourceFile(path, changes.get(path), version, true)
    : original(path, version, ...args);
  for (let pass = 1; pass <= 8; pass++) {
    const program = ts.createProgram(config.fileNames, config.options, host);
    const checker = program.getTypeChecker();
    let count = 0;
    const pending = [];
    for (const source of program.getSourceFiles()) {
      const file = relative(root, source.fileName);
      if (source.isDeclarationFile || !file.startsWith('src/')) continue;
      const errors = program.getSemanticDiagnostics(source);
      const edits = layersOf(file).includes('kernel') ? [] : collect(source, errors, checker);
      if (!edits.length) {
        for (const d of errors) {
          const { line, character } = source.getLineAndCharacterOfPosition(d.start);
          const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
          pending.push(`${file}:${line + 1}:${character + 1} TS${d.code} ${message}`);
        }
        continue;
      }
      let text = source.text;
      let limit = text.length;
      for (const { start, end, replacement } of edits) {
        if (end > limit) continue; // nested expressions are reconsidered on the next pass
        text = text.slice(0, start) + replacement + text.slice(end);
        limit = start;
        count++;
      }
      if (text.includes('requireIndex(') && !source.text.includes('requireIndex(')) {
        const named = /import \{ ([^}\n]+) \} from '(@\/systems|\.)\/record-entry';/;
        if (named.test(text)) text = text.replace(named, "import { $1, requireIndex } from '$2/record-entry';");
        else text = "import { requireIndex } from '@/systems/record-entry';\n" + text;
      }
      changes.set(source.fileName, text);
    }
    console.log(`Pass ${pass}: ${count} rewrites`);
    if (count) continue;
    console.log(`${changes.size} changed files, ${pending.length} remaining diagnostics`);
    for (const detail of pending) console.log(detail);
    return changes;
  }
  throw Error('Migration did not converge. No files written.');
}

if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--write')) {
  throw Error('Usage: yarn fix:strict-index [--write]');
}
const changes = migrate();
if (process.argv[2] === '--write') {
  for (const [file, text] of changes) {
    if (readFileSync(file, 'utf8') !== text) writeFileSync(file, text);
  }
}
