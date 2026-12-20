// Deterministic, opt-in migration of required indexed reads. Never run as a build step.
// Review every diff for keys that may legitimately be missing before committing.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';
import { layersOf } from '../architecture/layers.mjs';

const root = resolve(import.meta.dirname, '..');
const fixtures = process.argv.includes('--fixtures');
const config = ts.getParsedCommandLineOfConfigFile(resolve(root, 'tsconfig.json'), {}, {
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

// A repeated check of an immutable local can live on the initializer if the
// very next statement unconditionally needs the value. Never hoist checks
// out of branches or callbacks, or cache reads of mutable game records.
function consolidateFixtureChecks(source, checker, edit) {
  if (!source.text.includes('fixtureValue(')) return;
  const uses = new Map();
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        node.expression.text === 'fixtureValue' && node.arguments.length === 1 && ts.isIdentifier(node.arguments[0])) {
      const decl = checker.getSymbolAtLocation(node.arguments[0])?.valueDeclaration;
      if (decl && decl.getSourceFile() === source && ts.isVariableDeclaration(decl) &&
          (decl.parent.flags & ts.NodeFlags.Const) && decl.initializer && !decl.type &&
          (indexed(decl.initializer) || ts.isPropertyAccessExpression(decl.initializer))) {
        if (!uses.has(decl)) uses.set(decl, []);
        uses.get(decl).push(node);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  for (const [decl, calls] of uses) {
    if (calls.length < 2) continue;
    const statement = decl.parent.parent;
    const block = statement.parent;
    if (!ts.isBlock(block) || decl.parent.declarations.length !== 1) continue;
    const next = block.statements[block.statements.indexOf(statement) + 1];
    if (!next) continue;
    let expression = ts.isExpressionStatement(next) ? next.expression
      : ts.isVariableStatement(next) ? next.declarationList.declarations[0]?.initializer : undefined;
    if (!expression || expression.getStart(source) !== calls[0].getStart(source)) continue;
    edit(decl.initializer, `fixtureValue(${decl.initializer.getText(source)})`);
    for (const call of calls) edit(call, call.arguments[0].getText(source));
  }
}

function collect(source, errors, checker) {
  const edits = new Map();
  function edit(node, replacement) {
    edits.set(node, { start: node.getStart(source), end: node.end, replacement });
  }
  function requireRead(node) {
    if (fixtures) {
      // Playwright serializes these callbacks into another JS realm.
      if (node && ts.findAncestor(node, n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
          && ['evaluate', 'evaluateAll', 'evaluateHandle', 'addInitScript', 'waitForFunction'].includes(n.expression.name.text))) return;
      if (!node || !ts.isExpression(node) ||
          ts.isCallExpression(node) || ts.isNonNullExpression(node)) return;
      if (ts.findAncestor(node, ts.isTypeNode)) return;
      const parent = node.parent;
      if (ts.isPostfixUnaryExpression(parent) || ts.isPrefixUnaryExpression(parent) &&
          [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator)) return;
      if (ts.isBinaryExpression(parent) && parent.left === node && ts.isAssignmentOperator(parent.operatorToken.kind)) return;
      if (ts.isCallExpression(parent) && parent.expression === node && !ts.isIdentifier(node)) return;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) return;
      if (ts.isBindingElement(parent)) return;
      if (!checker.getTypeAtLocation(node).types?.some(t => t.flags & ts.TypeFlags.Undefined)) return;
      const value = node.getText(source);
      edit(node, `${ts.isShorthandPropertyAssignment(parent) ? value + ': ' : ''}fixtureValue(${value})`);
      return;
    }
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
  const seen = new Set();
  function required(node) {
    if (!node) return;
    node = ts.skipParentheses(node);
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isConditionalExpression(node)) {
      required(node.whenTrue);
      required(node.whenFalse);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      required(node.right);
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isSpreadAssignment(prop)) requireRead(fixtures ? prop.expression : origin(prop.expression, checker));
        if (ts.isPropertyAssignment(prop) && (fixtures || ts.isComputedPropertyName(prop.name))
          && ts.isObjectLiteralExpression(prop.initializer)) required(prop.initializer);
      }
    } else if (ts.isIdentifier(node)) {
      const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (fixtures) {
        if (decl && decl.getSourceFile() === source && ts.isVariableDeclaration(decl) &&
            (decl.parent.flags & ts.NodeFlags.Const) && decl.initializer && ts.isObjectLiteralExpression(decl.initializer)) {
          required(decl.initializer);
        } else requireRead(node);
        return;
      }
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
    } else requireRead(fixtures ? node : origin(node, checker));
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
  if (!fixtures) visit(source);
  else if (!errors.length) consolidateFixtureChecks(source, checker, edit);
  for (const d of errors) {
    if (![18048, 2532, 2538, 2345, 2322, 2488, 2769, 2722, 2418, 2339, 2464].includes(d.code)) continue;
    const end = d.start + d.length;
    let node = ts.getTokenAtPosition(source, d.start);
    while (node.parent && node.parent.end <= end && node.parent.getStart(source) === d.start) node = node.parent;
    if (node.end !== end) continue;
    if (fixtures && ts.isComputedPropertyName(node)) {
      if (d.code === 2418) required(node.parent.initializer);
      else requireRead(node.expression);
    } else if (ts.isReturnStatement(node.parent)) {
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
      if (source.isDeclarationFile || !file.startsWith(fixtures ? 'tests/' : 'src/')) continue;
      const errors = program.getSemanticDiagnostics(source);
      const edits = !fixtures && layersOf(file).includes('kernel') ? [] : collect(source, errors, checker);
      if (!edits.length) {
        for (const d of errors) {
          const { line, character } = source.getLineAndCharacterOfPosition(d.start);
          const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
          const context = source.text.slice(source.getPositionOfLineAndCharacter(line, 0), d.start + 180).split('\n', 1)[0].trim();
          pending.push(`${file}:${line + 1}:${character + 1} TS${d.code} ${message.slice(0, 48)} | ${context.slice(0, 180)}`);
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
      if (fixtures && text.includes('fixtureValue(') && !source.text.includes('fixtureValue(')) {
        const path = relative(dirname(file), 'tests/helpers/fixture-value').replaceAll('\\', '/');
        text = `import { fixtureValue } from '${path.startsWith('.') ? path : './' + path}';\n` + text;
      }
      if (!fixtures && text.includes('requireIndex(') && !source.text.includes('requireIndex(')) {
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

if (process.argv.slice(2).some(arg => !['--fixtures', '--write'].includes(arg))) {
  throw Error('Usage: yarn fix:strict-index [--fixtures] [--write]');
}
const changes = migrate();
if (process.argv.includes('--write')) {
  for (const [file, text] of changes) {
    if (readFileSync(file, 'utf8') !== text) writeFileSync(file, text);
  }
}
