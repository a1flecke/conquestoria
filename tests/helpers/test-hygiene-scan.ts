import ts from 'typescript';

/**
 * TypeScript-AST scanners for test-timeout and flakiness anti-patterns:
 * 1. `vi.resetModules()` outside leaf asset-cache suites (re-evaluates the engine/persistence graph).
 * 2. Dynamic `import(...)` inside `it`/`test`/`beforeEach`/`afterEach` hooks (bills Vite's lazy
 *    TypeScript transform to a single test's 5 s timeout instead of file-load time).
 * 3. Positive-delay `new Promise(r => setTimeout(r, N))` wall-clock sleeps (`N > 0`) in real-timer tests.
 */

const TEST_OR_HOOK_CALLEES = new Set(['it', 'test', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll']);

function isTestOrHookCall(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  const expr = node.expression;
  if (ts.isIdentifier(expr) && TEST_OR_HOOK_CALLEES.has(expr.text)) return true;
  if (
    ts.isPropertyAccessExpression(expr)
    && ts.isIdentifier(expr.expression)
    && TEST_OR_HOOK_CALLEES.has(expr.expression.text)
  ) {
    return true;
  }
  return false;
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

export interface TestHygieneHit {
  readonly line: number;
  readonly detail: string;
}

export function findResetModulesCalls(source: string, fileName: string = 'sample.test.ts'): TestHygieneHit[] {
  if (!source.includes('resetModules')) return [];
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const hits: TestHygieneHit[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === 'vi'
      && node.expression.name.text === 'resetModules'
    ) {
      hits.push({ line: lineOf(sf, node), detail: 'vi.resetModules()' });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

export function findInTestDynamicImports(source: string, fileName: string = 'sample.test.ts'): TestHygieneHit[] {
  if (!source.includes('import(')) return [];
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const hits: TestHygieneHit[] = [];
  const visit = (node: ts.Node, inTestOrHook: boolean): void => {
    const inside = inTestOrHook || isTestOrHookCall(node);
    if (
      inside
      && ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const arg = node.arguments[0];
      const spec = arg && ts.isStringLiteral(arg) ? arg.text : '<dynamic>';
      hits.push({ line: lineOf(sf, node), detail: spec });
    }
    ts.forEachChild(node, child => visit(child, inside));
  };
  visit(sf, false);
  return hits;
}

export function findWallClockPromiseSleeps(source: string, fileName: string = 'sample.test.ts'): TestHygieneHit[] {
  if (!source.includes('setTimeout')) return [];
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const hits: TestHygieneHit[] = [];
  const usesFakeTimers = source.includes('useFakeTimers');
  if (usesFakeTimers) return [];

  const visit = (node: ts.Node, inPromiseExecutor: boolean): void => {
    const insidePromise = inPromiseExecutor || (
      ts.isNewExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'Promise'
    );
    if (
      insidePromise
      && ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'setTimeout'
      && node.arguments.length >= 2
    ) {
      const delayArg = node.arguments[1];
      if (delayArg && ts.isNumericLiteral(delayArg) && Number(delayArg.text) > 0) {
        hits.push({ line: lineOf(sf, node), detail: `setTimeout(..., ${delayArg.text})` });
      }
    }
    ts.forEachChild(node, child => visit(child, insidePromise));
  };
  visit(sf, false);
  return hits;
}
