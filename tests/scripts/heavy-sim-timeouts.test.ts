import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findUnboundedSimTests } from '../helpers/heavy-sim-scan';
import { findInTestDynamicImports, findResetModulesCalls, findWallClockPromiseSleeps } from '../helpers/test-hygiene-scan';
import { simTimeout, SIM_SLOWDOWN_FACTOR } from '../helpers/sim-timeout';

// Recurring flake class (#608, #1133, and again in the #420 follow-up arc): a test that loops over turns/rounds relies
// on vitest's 5 s default, which a busy host or a CI shard exceeds. tests/helpers/sim-timeout.ts is the shared sizing;
// this test is the ratchet that stops the shape from coming back.

const TESTS = join(process.cwd(), 'tests');

function testFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'e2e') continue;
      testFiles(full, out);
    } else if (full.endsWith('.test.ts') || full.endsWith('.test.tsx')) {
      out.push(full);
    }
  }
  return out;
}

// Shrinking allowlist: only leaf renderer asset-cache unit tests may call vi.resetModules() until
// those loaders expose a reset/DI seam. Storage, UI, domain, engine, and system tests must inject
// fresh clients (e.g. createDbClient / createIsolatedSaves) instead of wiping the module graph.
const RESET_MODULES_ALLOWLIST = new Set([
  'tests/adapters/renderer/canvas-asset-ready.test.ts',
  'tests/adapters/renderer/improvements/improvement-markers.test.ts',
  'tests/adapters/renderer/sprites/sprite-cache-lifecycle.test.ts',
  'tests/adapters/renderer/sprites/sprite-load-queue.test.ts',
  'tests/adapters/renderer/terrain/terrain-tiles.test.ts',
  'tests/adapters/renderer/wonders/legendary-wonder-art-loader.test.ts',
]);

const FORBIDDEN_IN_TEST_IMPORT_SPEC = /^(?:@\/engine\/setup\/|@\/adapters\/(?:storage|ui)\/|(?:\.\.\/)+helpers\/saves\b)/;
const ZERO_IN_TEST_IMPORT_DIR = /^tests\/adapters\/(?:storage|ui)\//;

describe('heavy simulation tests declare an explicit timeout', () => {
  it('no test loops over 15+ turns/rounds on the 5 s default', () => {
    const offenders = testFiles(TESTS).filter(file => !file.endsWith('heavy-sim-timeouts.test.ts')).flatMap(file => {
      const source = readFileSync(file, 'utf8');
      return findUnboundedSimTests(source).map(hit => `${relative(process.cwd(), file)}: ${hit.name} (loop ${hit.loopBound})`);
    });
    expect(offenders).toEqual([]);
  });

  it('the scanner catches the shape it exists for', () => {
    const bad = `it('runs many turns', () => {\n  for (let i = 0; i < 60; i++) s = processTurn(s, bus);\n});`;
    expect(findUnboundedSimTests(bad)).toHaveLength(1);
    expect(findUnboundedSimTests(`it('x', () => {\n  for (let i = 0; i < 60; i++) s = processTurn(s, bus);\n}, 30_000);`)).toEqual([]);
    expect(findUnboundedSimTests(`it('x', () => {\n  for (let i = 0; i < 60; i++) s = processTurn(s, bus);\n}, simTimeout(2500));`)).toEqual([]);
    expect(findUnboundedSimTests(`it('x', () => {\n  for (let i = 0; i < 60; i++) s = processTurn(s, bus);\n}, { timeout: 30000 });`)).toEqual([]);
    expect(findUnboundedSimTests(`it('x', () => {\n  for (let i = 0; i < 5; i++) s = processTurn(s, bus);\n});`)).toEqual([]);
    expect(findUnboundedSimTests(`it('x', () => {\n  for (let i = 0; i < 60; i++) pure(s);\n});`)).toEqual([]);
    const named = `const TURNS = 120;\nit('x', () => {\n  for (let i = 0; i < TURNS; i++) s = processTurn(s, bus);\n});`;
    expect(findUnboundedSimTests(named)).toHaveLength(1);
  });

  it('sizes a timeout from the solo worst case with one documented factor and a floor', () => {
    expect(simTimeout(100)).toBe(15_000);
    expect(simTimeout(10_000)).toBe(10_000 * SIM_SLOWDOWN_FACTOR);
  });
});

describe('test-hygiene shift-left guardrails (no cold in-test imports, resetModules bloat, or sleep races)', () => {
  const allTestFiles = testFiles(TESTS).filter(file => !file.endsWith('heavy-sim-timeouts.test.ts'));

  it('forbids vi.resetModules() outside the leaf renderer asset-cache allowlist', () => {
    const unexpected: string[] = [];
    const seenAllowed = new Set<string>();
    for (const file of allTestFiles) {
      const rel = relative(process.cwd(), file);
      const hits = findResetModulesCalls(readFileSync(file, 'utf8'), rel);
      if (hits.length === 0) continue;
      if (RESET_MODULES_ALLOWLIST.has(rel)) {
        seenAllowed.add(rel);
      } else {
        unexpected.push(...hits.map(h => `${rel}:${h.line} calls ${h.detail}`));
      }
    }
    const staleAllowlist = [...RESET_MODULES_ALLOWLIST].filter(rel => !seenAllowed.has(rel));
    expect(unexpected).toEqual([]);
    expect(staleAllowlist).toEqual([]);
  });

  it('forbids dynamic import() inside tests/hooks for storage, UI, and engine setup modules', () => {
    const offenders: string[] = [];
    for (const file of allTestFiles) {
      const rel = relative(process.cwd(), file);
      const source = readFileSync(file, 'utf8');
      if (!source.includes('import(')) continue;
      if (
        !ZERO_IN_TEST_IMPORT_DIR.test(rel)
        && !source.includes('@/engine/setup/')
        && !source.includes('@/adapters/storage/')
        && !source.includes('@/adapters/ui/')
        && !source.includes('helpers/saves')
      ) {
        continue;
      }
      const hits = findInTestDynamicImports(source, rel);
      for (const hit of hits) {
        if (ZERO_IN_TEST_IMPORT_DIR.test(rel) || FORBIDDEN_IN_TEST_IMPORT_SPEC.test(hit.detail)) {
          offenders.push(`${rel}:${hit.line} dynamic import('${hit.detail}') inside test/hook — hoist to top-level static import`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('forbids positive-delay wall-clock Promise setTimeout sleeps in real-timer tests', () => {
    const offenders: string[] = [];
    for (const file of allTestFiles) {
      const rel = relative(process.cwd(), file);
      const hits = findWallClockPromiseSleeps(readFileSync(file, 'utf8'), rel);
      for (const hit of hits) {
        offenders.push(`${rel}:${hit.line} uses ${hit.detail} — await a deterministic promise or macrotask flush (0 ms)`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('AST scanners catch the exact anti-patterns they exist for and ignore safe forms', () => {
    expect(findResetModulesCalls(`// vi.resetModules()\nvi.resetModules();`)).toEqual([{ line: 2, detail: 'vi.resetModules()' }]);
    expect(findResetModulesCalls(`const note = 'vi.resetModules()';`)).toEqual([]);

    expect(findInTestDynamicImports(`it('lazy', async () => { await import('@/engine/setup/game-state'); });`))
      .toEqual([{ line: 1, detail: '@/engine/setup/game-state' }]);
    expect(findInTestDynamicImports(`beforeEach(async () => { await import('../../helpers/saves'); });`))
      .toEqual([{ line: 1, detail: '../../helpers/saves' }]);
    expect(findInTestDynamicImports(`const mod = await import('@/engine/setup/game-state');`)).toEqual([]);

    expect(findWallClockPromiseSleeps(`await new Promise(resolve => setTimeout(resolve, 50));`))
      .toEqual([{ line: 1, detail: 'setTimeout(..., 50)' }]);
    expect(findWallClockPromiseSleeps(`await new Promise(resolve => setTimeout(resolve, 0));`)).toEqual([]);
    expect(findWallClockPromiseSleeps(`vi.useFakeTimers();\nawait new Promise(resolve => setTimeout(resolve, 50));`)).toEqual([]);
  });
});
