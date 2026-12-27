import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildImportGraph,
  findCycleComponents,
  loadRepoImportGraph,
  loadRepoSources,
} from './import-graph';
import { evaluateRules, formatViolation, matchesModule, type ArchitectureRule } from './rule-engine';
import { ARCHITECTURE_RULES } from './rules';
import { simTimeout } from '../../helpers/sim-timeout';

const messages = (graph: ReturnType<typeof buildImportGraph>, rules: readonly ArchitectureRule[]) =>
  evaluateRules(graph, rules).map(violation => violation.message);

describe('#1241 — the repository satisfies its import-seam rules', () => {
  // 7.9 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('has no violations (each failure names the rule id, the edge and the why)', () => {
    expect(evaluateRules(loadRepoImportGraph(), ARCHITECTURE_RULES).map(formatViolation)).toEqual([]);
  }, simTimeout(3_949));

  it('every rule id is unique and carries a real why', () => {
    const ids = ARCHITECTURE_RULES.map(rule => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const rule of ARCHITECTURE_RULES) {
      expect(rule.id, rule.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(rule.why.trim().length, rule.id).toBeGreaterThanOrEqual(20);
    }
  });

  // 2.1 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('bites on the real tree: an extra binding taken across the crisis dispatch seam reports the rule id and its why', () => {
    const sources = loadRepoSources(['src']);
    sources['src/systems/crisis-lifecycle.ts'] += "\nimport { getCrisisSeverity } from '@/systems/crisis-progression';\n";
    const graph = buildImportGraph(sources);
    const hit = evaluateRules(graph, ARCHITECTURE_RULES).find(violation => violation.ruleId === 'crisis-lifecycle-single-dispatch-seam');
    expect(hit?.message).toContain('the only allowed seam is {tickCrisisByArchetype}');
    expect(formatViolation(hit!)).toContain(`why: ${ARCHITECTURE_RULES[0]!.why}`);
  }, simTimeout(1_068));
});

describe('#1241 — the graph parser', () => {
  const graph = buildImportGraph({
    'src/a.ts': [
      "import { x } from './b';",
      "import type { T } from './c';",
      "import { type U, type V } from './d';",
      "import { type W, y } from './e';",
      "export * from './f';",
      "export type { G } from './g';",
      "import '@/side';",
      "import def, * as ns from '@/h';",
      "const lazy = () => import('./i');",
      "type Dyn = typeof import('./j');",
      "import { z } from 'vitest';",
      "// import { nope } from './nope';",
      "const s = \"import { nope } from './nope'\";",
    ].join('\n'),
    'src/b.ts': '', 'src/c.ts': '', 'src/d.ts': '', 'src/e.ts': '', 'src/f.ts': '', 'src/g.ts': '',
    'src/side.ts': '', 'src/h.ts': '', 'src/i.ts': '', 'src/j.ts': '', 'src/nope.ts': '',
    'src/pkg/index.ts': '',
    'src/k.tsx': "import '../src/pkg';",
  });
  const edge = (to: string) => graph.edgesFrom('src/a').find(e => e.to === `src/${to}`)!;

  it('resolves aliases, relatives, index modules and ignores externals', () => {
    expect(graph.targetsOf('src/a', 'all')).toEqual(
      ['src/b', 'src/c', 'src/d', 'src/e', 'src/f', 'src/g', 'src/h', 'src/i', 'src/j', 'src/side'],
    );
    expect(graph.targetsOf('src/k', 'all')).toEqual(['src/pkg/index']);
  });

  it('classifies type-only versus runtime edges', () => {
    const typeOnly = Object.fromEntries(['b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'side'].map(m => [m, edge(m).typeOnly]));
    expect(typeOnly).toEqual({ b: false, c: true, d: true, e: false, f: false, g: true, h: false, i: false, j: true, side: false });
    expect(graph.targetsOf('src/a', 'runtime')).not.toContain('src/c');
  });

  it('records the bindings taken and ignores comments and string literals', () => {
    expect(edge('b').names).toEqual(['x']);
    expect(edge('h').names).toEqual(['default', '*']);
    expect(edge('f').names).toEqual(['*']);
    expect(edge('i').dynamic).toBe(true);
    expect(graph.targetsOf('src/a', 'all')).not.toContain('src/nope');
  });

  it('is deterministic regardless of the order files are supplied', () => {
    const files = { 'src/z.ts': "import './y';", 'src/y.ts': "import './x';", 'src/x.ts': '' };
    const reversed = Object.fromEntries(Object.entries(files).reverse());
    expect(buildImportGraph(reversed)).toEqual(expect.objectContaining({ modules: buildImportGraph(files).modules, edges: buildImportGraph(files).edges }));
  });

  it('agrees with the #1013 maintainability audit on every runtime cycle', () => {
    const baseline = JSON.parse(readFileSync(resolve(__dirname, '../../../docs/maintainability-audit-baseline.json'), 'utf8')) as {
      runtimeCycles: string[][];
    };
    const repo = loadRepoImportGraph();
    const production = new Set(repo.modules.filter(id => id.startsWith('src/') && repo.pathOf(id).endsWith('.ts')));
    const mine = findCycleComponents(repo, production, 'runtime')
      .map(component => component.map(id => repo.pathOf(id)).sort())
      .sort((a, b) => (a.join('|') < b.join('|') ? -1 : 1));
    expect(mine).toEqual(baseline.runtimeCycles);
  });
});

describe('#1241 — the import-seam kind fails when it should (fixture graphs)', () => {
  const why = 'fixture rule: states a real design reason for the constraint';

  describe('import-seam', () => {
    const rule = (names: string[]): ArchitectureRule =>
      ({ id: 'one-seam', kind: 'import-seam', from: 'src/a', to: 'src/b', names, edges: 'all', why }) as ArchitectureRule;
    it('accepts exactly the named seam', () => {
      expect(messages(buildImportGraph({ 'src/a.ts': "import { tick } from './b';", 'src/b.ts': '' }), [rule(['tick'])])).toEqual([]);
    });
    it('rejects an extra binding and a vanished seam', () => {
      const wide = buildImportGraph({ 'src/a.ts': "import { tick, helper } from './b';", 'src/b.ts': '' });
      expect(messages(wide, [rule(['tick'])])).toEqual(['src/a takes {helper, tick} from src/b; the only allowed seam is {tick}']);
      const none = buildImportGraph({ 'src/a.ts': '', 'src/b.ts': '' });
      expect(messages(none, [rule(['tick'])])[0]).toContain('the seam is gone');
    });
  });

  it('rejects duplicate ids and a throwaway why', () => {
    const rule: ArchitectureRule = { id: 'dup', kind: 'import-seam', from: 'src/a', to: 'src/b', names: ['x'], edges: 'all', why: 'short' };
    const result = messages(buildImportGraph({ 'src/a.ts': "import { x } from './b';", 'src/b.ts': '' }), [rule, rule]);
    expect(result).toContain('duplicate rule id');
    expect(result.some(message => message.startsWith('`why` must state'))).toBe(true);
  });

  it('globs: * stays inside a path segment, ** crosses directories', () => {
    expect(matchesModule('src/systems/crisis-*', 'src/systems/crisis-effects')).toBe(true);
    expect(matchesModule('src/systems/crisis-*', 'src/systems/sub/crisis-effects')).toBe(false);
    expect(matchesModule('src/adapters/ui/**', 'src/adapters/ui/panels/deep/x')).toBe(true);
    expect(matchesModule('src/adapters/ui/**', 'src/uix/y')).toBe(false);
  });
});
