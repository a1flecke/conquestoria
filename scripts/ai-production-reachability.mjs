#!/usr/bin/env node
// #1977 PR 1: production-reachability guard for `src/ai/**` exports.
//
// Every value export declared under `src/ai/` must either be referenced by production code
// under `src/` or be explicitly designated in `DESIGNATED_TEST_ONLY_AI_EXPORTS` below with a
// documented reason. Redundant AI turn entry points (such as the retired `processAITurn` and
// `processMajorCivStrategicTurn`) must never reappear.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Intentional test-only or harness-only value exports in `src/ai/`. Shrink-only: adding a new
 * production-unreferenced AI export without updating this explicit table fails the check, and
 * any entry that becomes production-referenced or deleted is rejected as stale.
 */
export const DESIGNATED_TEST_ONLY_AI_EXPORTS = {
  'src/ai/ai-decision-trace.ts:createAIProductionAttributionTrace': 'Test/evaluation trace factory for attribution fixtures',
  'src/ai/ai-hostility.ts:isHullExposed': 'Focused unit-test query for transport withdrawal safety',
  'src/ai/ai-production.ts:generateAIProductionCandidates': 'Focused unit-test inspection surface for candidate scoring',
  'src/ai/ai-resource-marketplace.ts:AI_ACCESS_DURATION_TURNS': 'Constant verified by resource marketplace tests',
  'src/ai/ai-spy-decisions.ts:chooseAiMission': 'Focused unit-test entry for espionage mission selection',
  'src/ai/ai-spy-decisions.ts:shouldAiRecruitSpy': 'Focused unit-test entry for espionage recruitment gate',
  'src/ai/ai-strategy.ts:chooseTech': 'Focused unit-test entry for AI tech selection',
  'src/ai/ai-tactics.ts:chooseUnitTacticalAction': 'Focused unit-test entry for tactical action ranking',
  'src/ai/ai-tech-bespoke-value.ts:INTENTIONALLY_ZERO_VALUE_TECHS': 'Audit table verified by tech-evaluation coverage tests',
  'src/ai/ai-upgrades.ts:processAIUpgrades': 'Cloning wrapper for focused unit tests of upgrade passes',
  'src/ai/ai-worker-development.ts:collectWorkerDevelopmentJobs': 'Focused unit-test entry for worker job collection',
  'src/ai/ai-worker-development.ts:processWorkerDevelopment': 'Cloning wrapper for focused unit tests of worker development',
  'src/ai/basic-ai.ts:chooseAiMission': 'Compatibility re-export for espionage unit tests',
  'src/ai/basic-ai.ts:processPreparedAITurn': 'Cloning wrapper used by AI Arena harness and round-scheduler parity tests',
  'src/ai/basic-ai.ts:shouldAiRecruitSpy': 'Compatibility re-export for espionage unit tests',
};

const toPosix = (p) => String(p).split('\\').join('/');

function walkTsFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if ((entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function isDeclarationName(node) {
  const p = node.parent;
  if (!p) return false;
  if ((ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isVariableDeclaration(p)
    || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p))
    && p.name === node) {
    return true;
  }
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return true;
  if (ts.isExportSpecifier(p)) return true;
  if (ts.isPropertyAssignment(p) && p.name === node) return true;
  if (ts.isPropertySignature(p) && p.name === node) return true;
  if (ts.isMethodSignature(p) && p.name === node) return true;
  if (ts.isParameter(p) && p.name === node) return true;
  return false;
}

function isInsideTypeNode(node) {
  let cur = node.parent;
  while (cur) {
    if (ts.isTypeNode(cur) || ts.isInterfaceDeclaration(cur) || ts.isTypeAliasDeclaration(cur)) return true;
    cur = cur.parent;
  }
  return false;
}

function extractValueExports(sf) {
  const names = [];
  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExported = mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (isExported) {
      if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) {
        names.push(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) names.push(decl.name.text);
        }
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        if (!spec.isTypeOnly) names.push(spec.name.text);
      }
    }
  }
  return [...new Set(names)].sort();
}

function collectReferencedIdentifiers(sf) {
  const refs = new Set();
  function visit(node) {
    if (ts.isIdentifier(node) && !isDeclarationName(node) && !isInsideTypeNode(node)) {
      refs.add(node.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return refs;
}

export function findUnreferencedAiExports(rootDir = REPO_ROOT) {
  const srcDir = join(rootDir, 'src');
  const srcFiles = walkTsFiles(srcDir).sort();
  const parsed = [];
  for (const file of srcFiles) {
    const rel = toPosix(relative(rootDir, file));
    const sourceText = readFileSync(file, 'utf8');
    if (!rel.startsWith('src/ai/') && !sourceText.includes('/ai/')) continue;
    const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
    parsed.push({ rel, sf, refs: collectReferencedIdentifiers(sf) });
  }

  const allRefs = new Set();
  for (const entry of parsed) {
    for (const name of entry.refs) allRefs.add(name);
  }

  const unreferenced = [];
  for (const entry of parsed) {
    if (!entry.rel.startsWith('src/ai/')) continue;
    for (const exportName of extractValueExports(entry.sf)) {
      if (!allRefs.has(exportName)) {
        unreferenced.push(`${entry.rel}:${exportName}`);
      }
    }
  }
  return unreferenced.sort();
}

export function findAiReachabilityProblems(
  rootDir = REPO_ROOT,
  designated = DESIGNATED_TEST_ONLY_AI_EXPORTS,
) {
  const unreferenced = findUnreferencedAiExports(rootDir);
  const unreferencedSet = new Set(unreferenced);
  const problems = [];

  for (const key of unreferenced) {
    if (!Object.prototype.hasOwnProperty.call(designated, key)) {
      problems.push(`production-unreferenced AI export without explicit designation: ${key}`);
    }
  }
  for (const key of Object.keys(designated).sort()) {
    if (!unreferencedSet.has(key)) {
      problems.push(`stale test-only AI export designation (now referenced in src/ or removed): ${key}`);
    }
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = findAiReachabilityProblems(REPO_ROOT);
  if (problems.length > 0) {
    console.error('AI production reachability check failed:');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(`AI production reachability ok (${Object.keys(DESIGNATED_TEST_ONLY_AI_EXPORTS).length} explicitly designated test-only export(s)).`);
}
