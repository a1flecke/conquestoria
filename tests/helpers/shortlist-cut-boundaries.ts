/**
 * #1922: a ranked list is never cut short and then filtered for what can actually be done.
 *
 * Babylon kept the three best-scoring expansion sites it knew, then dropped every one it could not reach. All three
 * lay across water, so nothing was left: no expansion plan, no settler, two cities for the whole campaign, beside
 * dozens of reachable sites that ranked fourth and lower. The same shape hid merchant ships from pirates behind the
 * 24 nearest land units, and a reachable port from a ship that knew three nearer ports on another sea.
 *
 * The cut is a cost bound, so it is legitimate; what is wrong is applying a feasibility test after it. This finds
 * a front cut (`.slice(0, n)`) whose result is then filtered, searched or skipped through:
 *   - in the same chain, past any `.map` / `.sort` / `.reverse`: `.filter`, `.find`, `.findIndex`, `.findLast`,
 *     `.some`, `.every`, `.flatMap`;
 *   - through a variable it initialises: one of those methods called on it, a spread of it into an array that is
 *     then searched, or a `for … of` loop over it that can `continue` or `break`.
 * Fix one by testing feasibility before the cut (filter, then slice), by ranking what can be done first (#1866's
 * landfalls, #1922's home-landmass sites), or with `takeFeasible` (`src/engine/ai/ai-feasible-shortlist.ts`), which spends
 * its budget on checks rather than on candidates. A cut whose later test is not a feasibility test (membership in
 * the first two, a per-turn trial budget over candidates already ranked feasible first) is marked
 * `// shortlist-cut: <reason>` within {@link MARKER_WINDOW_LINES} lines above it and counted in
 * {@link EXPECTED_SHORTLIST_CUT_MARKERS}, so a new one is a deliberate edit.
 */

import ts from 'typescript';

export interface SourceFile { path: string; source: string }
export interface ShortlistCutViolation { path: string; line: number; message: string }

const MARKER_WINDOW_LINES = 3;
const MARKER = /\/\/\s*shortlist-cut:\s*(\S.*)$/;

/** The reviewed cuts whose later test is not a feasibility test, by file. */
export const EXPECTED_SHORTLIST_CUT_MARKERS: Readonly<Record<string, number>> = {
  'src/engine/ai/ai-assault.ts': 1,
  'src/engine/ai/ai-decision-trace.ts': 1,
  'src/engine/ai/ai-expansion-sites.ts': 1,
  'src/engine/ai/ai-landing.ts': 1,
  'src/engine/ai/ai-objective-scoring.ts': 1,
  'src/engine/ai/ai-plan-portfolio.ts': 1,
  'src/engine/ai/ai-reconnaissance.ts': 1,
  'src/engine/ai/ai-worker-development.ts': 1,
  'src/engine/persistence/save-state-normalization.ts': 1,
  'src/domain/generals/great-general-abilities.queries.ts': 1,
  'src/domain/minor-civs/minor-civ.turn.ts': 1,
  'src/domain/networks/network-bonuses.queries.ts': 1,
};

const SEARCHES = new Set(['filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'flatMap']);
const PASS_THROUGH = new Set(['map', 'sort', 'reverse', 'toSorted', 'toReversed']);

function isFrontCut(node: ts.Node): node is ts.CallExpression & { expression: ts.PropertyAccessExpression } {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  if (node.expression.name.text !== 'slice' || node.arguments.length !== 2) return false;
  const start = node.arguments[0]!;
  return ts.isNumericLiteral(start) && start.text === '0';
}

/** The method called on `node`'s value, and the call, if `node` is the receiver of one. */
function calledOn(node: ts.Expression): { name: string; call: ts.CallExpression } | null {
  const access = node.parent;
  if (!access || !ts.isPropertyAccessExpression(access) || access.expression !== node) return null;
  const call = access.parent;
  if (!call || !ts.isCallExpression(call) || call.expression !== access) return null;
  return { name: access.name.text, call };
}

/** Follows `.map` / `.sort` links up from `expression`; the first other method, and the outermost expression. */
function chainAbove(expression: ts.Expression): { search: string | null; top: ts.Expression } {
  let top = expression;
  for (;;) {
    const next = calledOn(top);
    if (!next) return { search: null, top };
    if (SEARCHES.has(next.name)) return { search: next.name, top: next.call };
    if (!PASS_THROUGH.has(next.name)) return { search: null, top };
    top = next.call;
  }
}

function unwrap(node: ts.Node): ts.Node {
  let current = node;
  while (current.parent && (ts.isParenthesizedExpression(current.parent) || ts.isAsExpression(current.parent)
    || ts.isNonNullExpression(current.parent) || ts.isSatisfiesExpression(current.parent)
    || (ts.isConditionalExpression(current.parent) && current.parent.condition !== current)
    || (ts.isBinaryExpression(current.parent) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]
      .includes(current.parent.operatorToken.kind)))) current = current.parent;
  return current;
}

function enclosingScope(node: ts.Node): ts.Node {
  let current: ts.Node | undefined = node.parent;
  while (current && !ts.isFunctionLike(current) && !ts.isSourceFile(current)) current = current.parent;
  return current ?? node.getSourceFile();
}

function skipsThrough(loop: ts.ForOfStatement): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found || ts.isFunctionLike(node)) return;
    if ((ts.isContinueStatement(node) || ts.isBreakStatement(node)) && !node.label) {
      // Only a jump that belongs to this loop, not to a loop nested in it.
      let owner: ts.Node | undefined = node.parent;
      while (owner && owner !== loop && !ts.isIterationStatement(owner, false) && !ts.isSwitchStatement(owner)) {
        owner = owner.parent;
      }
      if (owner === loop) found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(loop.statement);
  return found;
}

/** How the value held in `name` is searched within `scope`, or null. */
function searchedVariable(name: string, declaration: ts.Identifier, scope: ts.Node): string | null {
  let found: string | null = null;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(node) && node !== declaration && node.text === name) {
      const parent = node.parent;
      if (ts.isForOfStatement(parent) && parent.expression === node && skipsThrough(parent)) {
        found = 'a for…of loop that skips';
        return;
      }
      if (ts.isSpreadElement(parent) && ts.isArrayLiteralExpression(parent.parent)) {
        const { search } = chainAbove(unwrap(parent.parent) as ts.Expression);
        if (search) { found = `a spread then .${search}`; return; }
      }
      const { search } = chainAbove(node);
      if (search) { found = `.${search}`; return; }
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return found;
}

export function findShortlistCutViolations(files: readonly SourceFile[]): {
  violations: ShortlistCutViolation[];
  markers: Record<string, number>;
} {
  const violations: ShortlistCutViolation[] = [];
  const markers: Record<string, number> = {};
  for (const { path, source } of files) {
    const lines = source.split('\n');
    const marked = (line: number): boolean => {
      for (let index = Math.max(0, line - MARKER_WINDOW_LINES); index <= line; index += 1) {
        if (MARKER.test(lines[index] ?? '')) return true;
      }
      return false;
    };
    const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (isFrontCut(node)) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.expression.name.getStart(sourceFile)).line;
        const { search, top } = chainAbove(node);
        let how: string | null = search ? `.${search} in the same chain` : null;
        if (!how) {
          const holder = unwrap(top).parent;
          if (holder && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) {
            const via = searchedVariable(holder.name.text, holder.name, enclosingScope(holder));
            if (via) how = `${via} on \`${holder.name.text}\``;
          }
        }
        if (how) {
          if (marked(line)) markers[path] = (markers[path] ?? 0) + 1;
          else violations.push({ path, line: line + 1, message: `a front cut is searched after it (${how})` });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { violations, markers };
}

/**
 * #1934: the same bug with n = 1. The first of a list sorted by straight-line distance is the target, and only then is
 * it found to lie across water: a spy stood on its shore for good facing a city it could not walk to, and warships
 * held off a headland for a port on another sea, each with a target it could reach further down the list. This finds
 * `[0]`, `.at(0)` or `requireIndex(list, 0)` on a list sorted by distance, in the same chain or through the variable
 * it initialises. Fix one with `takeFeasible` or `nearestSeaTarget`. One where straight line is the right measure (a
 * tile in sight, a list already filtered to what can be reached, an estimate) carries `// straight-line: <reason>`
 * within {@link MARKER_WINDOW_LINES} lines above the sort and is counted in {@link EXPECTED_STRAIGHT_LINE_MARKERS}.
 */
export const EXPECTED_STRAIGHT_LINE_MARKERS: Readonly<Record<string, number>> = {
  'src/engine/ai/ai-amphibious-routing.ts': 1,
  'src/engine/ai/ai-camp-clearing.ts': 1,
  'src/engine/ai/ai-capture-staging.ts': 1,
  'src/engine/ai/ai-nearest-on-landmass.ts': 1,
  'src/engine/ai/ai-pirate-response.ts': 1,
  'src/engine/ai/ai-reconnaissance.ts': 1,
  'src/engine/ai/ai-tactics.ts': 2,
  'src/engine/ai/ai-war-goals.ts': 1,
  'src/engine/ai/ai-spy-travel.ts': 1,
};

const STRAIGHT_LINE_MARKER = /\/\/\s*straight-line:\s*(\S.*)$/;

function sortsByDistance(node: ts.Node): node is ts.CallExpression & { expression: ts.PropertyAccessExpression } {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  if (!['sort', 'toSorted'].includes(node.expression.name.text) || !node.arguments[0]) return false;
  let found = false;
  const visit = (child: ts.Node): void => {
    if (ts.isIdentifier(child) && /^dist(?:ance)?$|Dist(?:ance)?$/.test(child.text)) found = true;
    if (!found) ts.forEachChild(child, visit);
  };
  visit(node.arguments[0]);
  return found;
}

const isZero = (node: ts.Expression | undefined) => !!node && ts.isNumericLiteral(node) && node.text === '0';

/** Is the first item of `list` taken right where it is written? */
function takesFirst(list: ts.Expression): boolean {
  const { parent } = list;
  if (ts.isElementAccessExpression(parent)) return parent.expression === list && isZero(parent.argumentExpression);
  if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === 'requireIndex') {
    return parent.arguments[0] === list && isZero(parent.arguments[1]);
  }
  const called = calledOn(list);
  return called?.name === 'at' && isZero(called.call.arguments[0]);
}

export function findStraightLinePicks(files: readonly SourceFile[]): {
  violations: ShortlistCutViolation[];
  markers: Record<string, number>;
} {
  const violations: ShortlistCutViolation[] = [];
  const markers: Record<string, number> = {};
  for (const { path, source } of files) {
    if (!/\.(?:sort|toSorted)\(/.test(source)) continue;
    const lines = source.split('\n');
    const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (sortsByDistance(node)) {
        const top = unwrap(chainAbove(node).top) as ts.Expression;
        let picked = takesFirst(top);
        const holder = top.parent;
        if (!picked && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) {
          const { name } = holder;
          const uses = (child: ts.Node): void => {
            if (ts.isIdentifier(child) && child !== name && child.text === name.text && takesFirst(child)) picked = true;
            if (!picked) ts.forEachChild(child, uses);
          };
          uses(enclosingScope(holder));
        }
        if (picked) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.expression.name.getStart(sourceFile));
          const marked = lines.slice(Math.max(0, line - MARKER_WINDOW_LINES), line + 1)
            .some(text => STRAIGHT_LINE_MARKER.test(text));
          if (marked) markers[path] = (markers[path] ?? 0) + 1;
          else violations.push({ path, line: line + 1, message: 'the nearest by straight line is taken without asking whether it can be reached' });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { violations, markers };
}
