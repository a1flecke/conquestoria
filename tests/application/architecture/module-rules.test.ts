import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  compileModuleRule,
  globToPath,
  matchesGlob,
  moduleRuleRotProblems,
  moduleRuleShapeProblems,
  patternsOf,
} from '../../../architecture/module-rule-compiler.mjs';
import { MODULE_RULES, type ModuleRule } from '../../../architecture/module-rules.mjs';
import { baselineProblems, cruiseSource, loadCruiseOptions } from '../../../scripts/architecture/dependency-check.mjs';
import { simTimeout } from '../../helpers/sim-timeout';

const CRUISE_SOLO_MS = 5_000;
const TYPE_ONLY = 'type:';
const WHY = 'fixture rule: states a real design reason for the constraint';

type Tree = Record<string, string[]>;
type Edge = { from: string; to: string };

const roots: string[] = [];
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

const specifier = (from: string, to: string, alias: boolean) => {
  const target = to.replace(/\.tsx?$/, '');
  if (alias) return `@/${target.slice('src/'.length)}`;
  const path = relative(dirname(from), target);
  return path.startsWith('.') ? path : `./${path}`;
};

async function cruiseTree(tree: Tree, rules: readonly ModuleRule[], alias = (_index: number) => true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'module-rules-')));
  roots.push(root);
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { moduleResolution: 'bundler', module: 'ESNext', paths: { '@/*': ['./src/*'] } } }));
  const files = new Set([...Object.keys(tree), ...Object.values(tree).flat().map((entry) => entry.replace(TYPE_ONLY, ''))]);
  for (const file of files) {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    const lines = (tree[file] ?? []).map((entry, index) => {
      const typeOnly = entry.startsWith(TYPE_ONLY);
      const target = specifier(file, typeOnly ? entry.slice(TYPE_ONLY.length) : entry, alias(index));
      return typeOnly ? `import type { Marker } from '${target}';` : `import '${target}';`;
    });
    writeFileSync(join(root, file), `${lines.join('\n')}\nexport type Marker = number;\n`);
  }
  const options = await loadCruiseOptions();
  const result = await cruiseSource({
    ...options,
    baseDir: root,
    tsConfig: { fileName: join(root, 'tsconfig.json') },
    ruleSet: { forbidden: rules.map(compileModuleRule) },
  });
  return result.summary.violations.map((violation) => ({ rule: violation.rule.name, from: violation.from, to: violation.to }));
}

const concrete = (glob: string, tag: string) => `${glob.replaceAll('**', tag).replaceAll('*', tag)}.ts`;

function violatingEdges(rule: ModuleRule): Edge[] {
  switch (rule.kind) {
    case 'forbidden-import': {
      const from = concrete(patternsOf(rule.from)[0]!, 'bitefrom');
      const to = patternsOf(rule.to).map((glob) => concrete(glob, 'biteto')).find((file) => file !== from)!;
      return [{ from, to }];
    }
    case 'acyclic-group': {
      const [first, second = first] = patternsOf(rule.members);
      const a = concrete(first!, 'bitea');
      const b = concrete(second!, 'biteb');
      return [{ from: a, to: b }, { from: b, to: a }];
    }
    case 'only-imported-by':
      return [{ from: `src/bite-intruders/${rule.id}.ts`, to: concrete(patternsOf(rule.target)[0]!, 'bite') }];
    case 'allowed-imports':
      return [{ from: concrete(patternsOf(rule.from)[0]!, 'bite'), to: `src/bite-outside/${rule.id}.ts` }];
  }
}

describe('#2056 A2: module rules compiled into dependency-cruiser', () => {
  it('limits unbounded geometry to the map API and seed-sensitive generators (#1974)', async () => {
    const rule: ModuleRule = {
      id: 'hex-plane-is-internal',
      kind: 'only-imported-by',
      target: 'src/kernel/deterministic-hex-plane',
      importers: ['src/kernel/hex-utils', 'src/systems/map-validation', 'src/systems/river-system'],
      why: 'Gameplay must honor horizontal wrapping and map bounds through the map API.',
    };
    const options = await loadCruiseOptions();
    const result = await cruiseSource({ ...options, ruleSet: { forbidden: [compileModuleRule(rule)] } });
    expect(result.summary.violations).toEqual([]);
    const target = 'src/kernel/deterministic-hex-plane.ts';
    const caller = 'src/engine/ai/routing.ts';
    expect(await cruiseTree({ [caller]: [target] }, [rule])).toEqual([
      { rule: rule.id, from: caller, to: target },
    ]);
  }, simTimeout(CRUISE_SOLO_MS));

  it('keeps the notification routers below every other application folder, including new ones', () => {
    const rule = MODULE_RULES.find((candidate) => candidate.id === 'notification-routers-below-presentation-and-app');
    const above = rule && 'to' in rule ? patternsOf(rule.to) : [];
    const probes = readdirSync('src/application', { withFileTypes: true })
      .filter((entry) => entry.name !== 'notification-routes')
      .map((entry) => (entry.isDirectory() ? `src/application/${entry.name}/probe.ts` : `src/application/${entry.name}`));
    expect(probes.length).toBeGreaterThan(5);
    expect(probes.filter((file) => !above.some((glob) => matchesGlob(glob, file)))).toEqual([]);
    expect(above.some((glob) => matchesGlob(glob, 'src/application/notification-routes/probe.ts'))).toBe(false);
  });

  it('every module rule bites: one generated violating edge per rule is reported under its name, alias and relative imports alike', async () => {
    const tree: Tree = {};
    const expected = MODULE_RULES.map((rule) => ({ rule: rule.id, edges: violatingEdges(rule) }));
    for (const { edges } of expected) for (const edge of edges) (tree[edge.from] ??= []).push(edge.to);
    const violations = await cruiseTree(tree, MODULE_RULES, (index) => index % 2 === 0);
    const missed = expected
      .filter(({ rule, edges }) => !violations.some((violation) => violation.rule === rule && edges.some((edge) => edge.from === violation.from)))
      .map(({ rule }) => rule);
    expect(missed).toEqual([]);
  }, simTimeout(CRUISE_SOLO_MS));

  it('every generated violating edge really is in its rule scope, so the bite test cannot pass by accident', () => {
    for (const rule of MODULE_RULES) {
      for (const edge of violatingEdges(rule)) {
        expect(edge.from, rule.id).not.toBe(edge.to);
        if (rule.kind === 'forbidden-import') expect(patternsOf(rule.from).some((glob) => matchesGlob(glob, edge.from)), rule.id).toBe(true);
        if (rule.kind === 'only-imported-by') expect(rule.importers.some((glob) => matchesGlob(glob, edge.from)), rule.id).toBe(false);
        if (rule.kind === 'allowed-imports') expect(rule.allowed.some((glob) => matchesGlob(glob, edge.to)), rule.id).toBe(false);
      }
    }
  });

  describe('each kind fails when it should and only then (generated trees)', () => {
    it('forbidden-import reports a runtime and a type-only edge alike', async () => {
      const rule: ModuleRule = { id: 'ui-not-core', kind: 'forbidden-import', from: 'src/adapters/ui/**', to: 'src/systems/core', why: WHY };
      const tree = { 'src/adapters/ui/panel.ts': ['src/systems/core.ts'], 'src/adapters/ui/typed.ts': [`${TYPE_ONLY}src/systems/core.ts`], 'src/systems/other.ts': ['src/systems/core.ts'] };
      expect(await cruiseTree(tree, [rule])).toEqual([
        { rule: 'ui-not-core', from: 'src/adapters/ui/panel.ts', to: 'src/systems/core.ts' },
        { rule: 'ui-not-core', from: 'src/adapters/ui/typed.ts', to: 'src/systems/core.ts' },
      ]);
    }, simTimeout(CRUISE_SOLO_MS));

    it('acyclic-group reports a cycle among members and ignores one that leaves the group', async () => {
      const rule: ModuleRule = { id: 'no-loop', kind: 'acyclic-group', members: 'src/g/*', why: WHY };
      const looped = await cruiseTree({ 'src/g/a.ts': ['src/g/b.ts'], 'src/g/b.ts': ['src/g/a.ts'] }, [rule]);
      expect(looped.map((violation) => violation.rule)).toContain('no-loop');
      const viaOutside = await cruiseTree({ 'src/g/a.ts': ['src/x.ts'], 'src/x.ts': ['src/g/a.ts'], 'src/g/b.ts': [] }, [rule]);
      expect(viaOutside).toEqual([]);
    }, simTimeout(CRUISE_SOLO_MS));

    it('only-imported-by lets listed importers and fellow targets import, and nobody else', async () => {
      const rule: ModuleRule = { id: 'guarded', kind: 'only-imported-by', target: 'src/low/*', importers: ['src/ok'], why: WHY };
      const tree = { 'src/ok.ts': ['src/low/a.ts'], 'src/low/b.ts': ['src/low/a.ts'], 'src/bad.ts': ['src/low/a.ts'] };
      expect(await cruiseTree(tree, [rule])).toEqual([{ rule: 'guarded', from: 'src/bad.ts', to: 'src/low/a.ts' }]);
    }, simTimeout(CRUISE_SOLO_MS));

    it('allowed-imports accepts exactly the declared set', async () => {
      const rule: ModuleRule = { id: 'closed-leaf', kind: 'allowed-imports', from: 'src/leaf', allowed: ['src/core/types', 'src/util'], why: WHY };
      const tree = { 'src/leaf.ts': ['src/core/types.ts', 'src/util.ts', 'src/heavy.ts'] };
      expect(await cruiseTree(tree, [rule])).toEqual([{ rule: 'closed-leaf', from: 'src/leaf.ts', to: 'src/heavy.ts' }]);
    }, simTimeout(CRUISE_SOLO_MS));
  });

  describe('rule hygiene (synthetic inputs)', () => {
    const files = ['src/low.ts', 'src/ok.ts', 'src/leaf.ts', 'src/util.ts'];
    const edges: Edge[] = [
      { from: 'src/ok.ts', to: 'src/low.ts' },
      { from: 'src/leaf.ts', to: 'src/util.ts' },
    ];

    it('reports a duplicate or reserved name, a non-kebab id, an unknown kind and a throwaway why', () => {
      const rule: ModuleRule = { id: 'dup', kind: 'acyclic-group', members: 'src/low', why: WHY };
      expect(moduleRuleShapeProblems([rule, rule])).toEqual(['dup: duplicate rule name']);
      expect(moduleRuleShapeProblems([rule], ['dup'])).toEqual(['dup: duplicate rule name']);
      expect(moduleRuleShapeProblems([{ ...rule, id: 'Not_Kebab' }])).toEqual(['Not_Kebab: the id must be kebab-case']);
      expect(moduleRuleShapeProblems([{ ...rule, kind: 'import-seam' } as unknown as ModuleRule])).toEqual(['dup: unknown kind import-seam']);
      expect(moduleRuleShapeProblems([{ ...rule, why: 'short' }])).toEqual([expect.stringMatching(/^dup: why must state/)]);
    });

    it('reports a pattern that matches no file instead of passing vacuously', () => {
      const rule: ModuleRule = { id: 'renamed', kind: 'forbidden-import', from: 'src/ok', to: 'src/gone', why: WHY };
      expect(moduleRuleRotProblems([rule], files, edges)).toEqual([
        'renamed: to pattern "src/gone" matches no source file; update or remove the rule',
      ]);
    });

    it('reports an allowed importer that imports none of its targets', () => {
      const rule: ModuleRule = { id: 'guarded', kind: 'only-imported-by', target: 'src/low', importers: ['src/ok', 'src/leaf'], why: WHY };
      expect(moduleRuleRotProblems([rule], files, edges)).toEqual([
        'guarded: allowed importer "src/leaf" imports none of its targets; delete it',
      ]);
    });

    it('reports an allowance that none of its modules imports', () => {
      const rule: ModuleRule = { id: 'closed-leaf', kind: 'allowed-imports', from: 'src/leaf', allowed: ['src/util', 'src/low'], why: WHY };
      expect(moduleRuleRotProblems([rule], files, edges)).toEqual([
        'closed-leaf: allowance "src/low" is imported by none of its modules; delete it',
      ]);
    });

    it('a pending importer is allowed and exempt from rot until it imports', () => {
      const rule: ModuleRule = { id: 'guarded', kind: 'only-imported-by', target: 'src/low', importers: ['src/ok'], pendingImporters: ['src/leaf'], why: WHY };
      expect(moduleRuleRotProblems([rule], files, edges)).toEqual([]);
      expect(compileModuleRule(rule).from.pathNot).toContain(globToPath('src/leaf'));
    });

    it('a pending importer that already imports must be promoted', () => {
      const rule: ModuleRule = { id: 'guarded', kind: 'only-imported-by', target: 'src/low', importers: [], pendingImporters: ['src/ok'], why: WHY };
      expect(moduleRuleRotProblems([rule], files, edges)).toEqual([
        'guarded: pending importer "src/ok" already imports its target; move it to importers',
      ]);
    });

    it('a pending allowance follows the same contract', () => {
      const pending: ModuleRule = { id: 'closed-leaf', kind: 'allowed-imports', from: 'src/leaf', allowed: ['src/util'], pendingAllowed: ['src/low'], why: WHY };
      expect(moduleRuleRotProblems([pending], files, edges)).toEqual([]);
      expect(compileModuleRule(pending).to.pathNot).toContain(globToPath('src/low'));
      const used: ModuleRule = { ...pending, allowed: [], pendingAllowed: ['src/util'] };
      expect(moduleRuleRotProblems([used], files, edges)).toEqual([
        'closed-leaf: pending allowance "src/util" is already imported; move it to allowed',
      ]);
    });

    it('a pending entry for a file that does not exist yet is not rot', () => {
      const rule: ModuleRule = { id: 'guarded', kind: 'only-imported-by', target: 'src/low', importers: ['src/ok'], pendingImporters: ['src/not-yet'], why: WHY };
      expect(moduleRuleRotProblems([rule], files, edges)).toEqual([]);
    });

    it('an entry both allowed and pending is a shape error', () => {
      const importer: ModuleRule = { id: 'guarded', kind: 'only-imported-by', target: 'src/low', importers: ['src/ok'], pendingImporters: ['src/ok'], why: WHY };
      const allowance: ModuleRule = { id: 'closed-leaf', kind: 'allowed-imports', from: 'src/leaf', allowed: ['src/util'], pendingAllowed: ['src/util'], why: WHY };
      expect(moduleRuleShapeProblems([importer, allowance])).toEqual([
        'guarded: "src/ok" is both allowed and pending',
        'closed-leaf: "src/util" is both allowed and pending',
      ]);
    });

    it('globs: * stays inside a path segment, ** crosses directories, and only .ts/.tsx files match', () => {
      expect(matchesGlob('src/systems/crisis-*', 'src/systems/crisis-effects.ts')).toBe(true);
      expect(matchesGlob('src/systems/crisis-*', 'src/systems/sub/crisis-effects.ts')).toBe(false);
      expect(matchesGlob('src/adapters/ui/**', 'src/adapters/ui/panels/deep/x.tsx')).toBe(true);
      expect(matchesGlob('src/adapters/ui/**', 'src/uix/y.ts')).toBe(false);
      expect(matchesGlob('src/core/types', 'src/core/types/ids.ts')).toBe(false);
    });

    it('a new violation of a module rule carries its why', () => {
      const violation = { rule: { name: 'guarded', severity: 'error' }, from: 'src/bad.ts', to: 'src/low.ts' };
      expect(baselineProblems([violation], [], [{ name: 'guarded', comment: WHY }])).toEqual([
        `new violation guarded | src/bad.ts | src/low.ts\n    why: ${WHY}`,
      ]);
    });
  });
});
