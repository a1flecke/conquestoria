#!/usr/bin/env node
// #2460 (M2.1): two-way CI ratchet for LOC and direct gameplay mutation counts on
// `src/main.ts` and `src/engine/turn/turn-manager.ts`, compared against the merge base.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const HARD_MAIN_CEILING_LINES = 600;
export const TRACKED_ROOT_FILES = [
  'src/main.ts',
  'src/engine/turn/turn-manager.ts',
];

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const STATE_ROOT_IDENTIFIERS = new Set([
  'state',
  'gameState',
  'newState',
  'nextState',
  'working',
  'workingState',
  'current',
  'currentState',
]);

const GAMEPLAY_STATE_PROPERTIES = new Set([
  'turn',
  'era',
  'commandSequence',
  'rngState',
  'currentPlayer',
  'gameOver',
  'winner',
  'units',
  'cities',
  'civilizations',
  'map',
  'minorCivs',
  'barbarianCamps',
  'pirates',
  'activeCrises',
  'pendingDiplomacyRequests',
  'legendaryWonderProjects',
  'legendaryWonderAvailability',
]);

const MUTATING_ARRAY_METHODS = new Set([
  'push',
  'pop',
  'splice',
  'shift',
  'unshift',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
]);

const ASSIGNMENT_OPERATORS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

export function countLines(text) {
  if (text.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return text.charCodeAt(text.length - 1) === 10 ? lines : lines + 1;
}

function unwrapExpression(expr) {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isAsExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function rootIdentifierOf(expr) {
  let current = unwrapExpression(expr);
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    current = unwrapExpression(current.expression);
  }
  return ts.isIdentifier(current) ? current.text : null;
}

function touchesGameplayState(expr) {
  let current = unwrapExpression(expr);
  const root = rootIdentifierOf(current);
  if (root && STATE_ROOT_IDENTIFIERS.has(root)) {
    return ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current);
  }
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    if (ts.isPropertyAccessExpression(current) && GAMEPLAY_STATE_PROPERTIES.has(current.name.text)) {
      return true;
    }
    current = unwrapExpression(current.expression);
  }
  return false;
}

/**
 * Counts direct gameplay state mutation sites in a TypeScript file using the TS AST:
 *   - assignments / compound assignments / `++` / `--` to state-rooted or gameplay-state fields
 *   - `delete` on state-rooted or gameplay-state fields
 *   - in-place array mutators (`.push`, `.splice`, etc.) on state-rooted or gameplay-state fields
 *   - direct `session.commit(...)`, `session.update(...)`, or `unpublished.adopt(...)` in `src/main.ts`
 */
export function countDirectMutations(sourceText, filePath = 'file.ts') {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const isMain = filePath === 'src/main.ts' || filePath.endsWith('/src/main.ts');
  let count = 0;

  function visit(node) {
    if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
      if (touchesGameplayState(node.left)) {
        count++;
      }
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
      && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      if (touchesGameplayState(node.operand)) {
        count++;
      }
    } else if (ts.isDeleteExpression(node)) {
      if (touchesGameplayState(node.expression)) {
        count++;
      }
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const methodName = callee.name.text;
        if (MUTATING_ARRAY_METHODS.has(methodName) && touchesGameplayState(callee.expression)) {
          count++;
        } else if (isMain) {
          const receiver = rootIdentifierOf(callee.expression);
          if (
            (receiver === 'session' || receiver === 'sessionHandle')
            && (methodName === 'commit' || methodName === 'update' || methodName === 'adopt')
          ) {
            count++;
          } else if (receiver === 'unpublished' && methodName === 'adopt') {
            count++;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return count;
}

export function measureRootBudgets(root = ROOT, files = TRACKED_ROOT_FILES) {
  const measured = {};
  for (const relPath of [...files].sort()) {
    const text = readFileSync(resolve(root, relPath), 'utf8');
    measured[relPath] = {
      lines: countLines(text),
      directMutations: countDirectMutations(text, relPath),
    };
  }
  return measured;
}

export function baselineForRootBudgets(measured, mainMaxCeiling = HARD_MAIN_CEILING_LINES) {
  const files = {};
  for (const relPath of Object.keys(measured).sort()) {
    files[relPath] = {
      maxLines: measured[relPath].lines,
      maxDirectMutations: measured[relPath].directMutations,
    };
  }
  return {
    schemaVersion: 1,
    mainMaxCeiling,
    files,
  };
}

/**
 * Verifies measured LOC and direct-mutation counts against the checked-in baseline
 * and (when provided) the merge-base baseline. Flags both increases (hard violations)
 * and decreases (tightening required) independently.
 */
export function checkRootBudgets(measured, baseline, previousBaseline = null) {
  const problems = [];
  if (!baseline || baseline.schemaVersion !== 1 || !baseline.files || typeof baseline.files !== 'object') {
    return ['root-budget-baseline.json is missing schemaVersion 1 or files map'];
  }

  if (typeof baseline.mainMaxCeiling !== 'number' || baseline.mainMaxCeiling > HARD_MAIN_CEILING_LINES) {
    problems.push(`mainMaxCeiling (${baseline.mainMaxCeiling}) exceeds hard ceiling of ${HARD_MAIN_CEILING_LINES} lines`);
  }

  const mainBudget = baseline.files['src/main.ts'];
  if (mainBudget && typeof baseline.mainMaxCeiling === 'number' && mainBudget.maxLines > baseline.mainMaxCeiling) {
    problems.push(`src/main.ts maxLines (${mainBudget.maxLines}) exceeds mainMaxCeiling (${baseline.mainMaxCeiling})`);
  }

  if (previousBaseline) {
    if (
      typeof previousBaseline.mainMaxCeiling === 'number'
      && typeof baseline.mainMaxCeiling === 'number'
      && baseline.mainMaxCeiling > previousBaseline.mainMaxCeiling
    ) {
      problems.push(`mainMaxCeiling increased from ${previousBaseline.mainMaxCeiling} to ${baseline.mainMaxCeiling}`);
    }
    for (const [relPath, prevEntry] of Object.entries(previousBaseline.files ?? {})) {
      const nextEntry = baseline.files[relPath];
      if (!nextEntry) {
        problems.push(`${relPath}: removed from root-budget-baseline.json`);
        continue;
      }
      if (nextEntry.maxLines > prevEntry.maxLines) {
        problems.push(`${relPath}: maxLines increased from ${prevEntry.maxLines} to ${nextEntry.maxLines} against merge base`);
      }
      if (nextEntry.maxDirectMutations > prevEntry.maxDirectMutations) {
        problems.push(`${relPath}: maxDirectMutations increased from ${prevEntry.maxDirectMutations} to ${nextEntry.maxDirectMutations} against merge base`);
      }
    }
  }

  for (const relPath of Object.keys(measured).sort()) {
    const actual = measured[relPath];
    const budget = baseline.files[relPath];
    if (!budget) {
      problems.push(`${relPath}: missing from root-budget-baseline.json`);
      continue;
    }
    if (actual.lines > budget.maxLines) {
      problems.push(`${relPath}: LOC increased to ${actual.lines} (budget ${budget.maxLines})`);
    } else if (actual.lines < budget.maxLines) {
      problems.push(`${relPath}: LOC decreased to ${actual.lines} (budget ${budget.maxLines}); tighten root-budget-baseline.json`);
    }
    if (actual.directMutations > budget.maxDirectMutations) {
      problems.push(`${relPath}: directMutations increased to ${actual.directMutations} (budget ${budget.maxDirectMutations})`);
    } else if (actual.directMutations < budget.maxDirectMutations) {
      problems.push(`${relPath}: directMutations decreased to ${actual.directMutations} (budget ${budget.maxDirectMutations}); tighten root-budget-baseline.json`);
    }
  }

  return problems;
}

function argument(flag) {
  const index = process.argv.indexOf(flag);
  return index < 0 ? undefined : process.argv[index + 1];
}

function main() {
  const mode = process.argv[2];
  const rootArg = argument('--root');
  const effectiveRoot = rootArg ? resolve(rootArg) : ROOT;
  const baselinePath = resolve(effectiveRoot, 'scripts/data/root-budget-baseline.json');
  const measured = measureRootBudgets(effectiveRoot);
  if (mode === 'refresh') {
    const next = baselineForRootBudgets(measured);
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`wrote ${relative(effectiveRoot, baselinePath)}`);
    return 0;
  }
  if (mode !== 'check') {
    console.error('usage: root-budget-ratchet.mjs check [--root <dir>] [--previous <baseline.json>] | refresh [--root <dir>]');
    return 2;
  }
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const previousPath = argument('--previous');
  const previousBaseline = previousPath ? JSON.parse(readFileSync(resolve(previousPath), 'utf8')) : null;
  const problems = checkRootBudgets(measured, baseline, previousBaseline);
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) return 1;
  console.log(`root budgets match ${relative(effectiveRoot, baselinePath)} (src/main.ts: ${measured['src/main.ts'].lines} LOC / ${measured['src/main.ts'].directMutations} mutations, src/engine/turn/turn-manager.ts: ${measured['src/engine/turn/turn-manager.ts'].lines} LOC / ${measured['src/engine/turn/turn-manager.ts'].directMutations} mutations)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
