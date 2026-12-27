import { describe, expect, it } from 'vitest';
import { contextRules } from '../../../architecture/context-rules.mjs';
import { ADAPTER_GROUPS, LAYERS, adapterGroupsOf, layersOf } from '../../../architecture/layers.mjs';
import { MODULE_RULES } from '../../../architecture/module-rules.mjs';
import {
  architectureProblems,
  baselineProblems,
  collectArchitectureProblems,
  cruiseSource,
  layerAssignmentProblems,
  loadCruiseOptions,
  prunedBaseline,
  unusedSelectorProblems,
} from '../../../scripts/architecture/dependency-check.mjs';
import {
  contextGraphReport,
  contextMapShapeProblems,
  readContextMap,
  type ContextMap,
} from '../../../scripts/architecture/context-graph.mjs';
import { simTimeout } from '../../helpers/sim-timeout';

const CRUISE_SOLO_MS = 5_000;

const violation = (rule: string, from: string, to: string) => ({ rule: { name: rule, severity: 'error' }, from, to });

describe('#2056 A1: dependency-cruiser layer rules', () => {
  it('finds no dependency violation outside the known-violations baseline, and no stale baseline entry', async () => {
    const parts = await collectArchitectureProblems();
    expect(architectureProblems(parts, { guard: false })).toEqual([]);
    expect(architectureProblems(parts, { guard: true })).toEqual([]);
  }, simTimeout(CRUISE_SOLO_MS));

  it('forbids every upward layer edge and every adapter-to-adapter edge, then applies every module rule', async () => {
    const options = await loadCruiseOptions();
    const names = options.ruleSet.forbidden.map((rule: { name: string }) => rule.name);
    const upward = LAYERS.flatMap((lower) =>
      LAYERS.filter((higher) => higher.rank > lower.rank).map((higher) => `layer-${lower.name}-not-to-${higher.name}`),
    );
    const siblings = ADAPTER_GROUPS.map((group) => `adapter-${group.name}-not-to-other-adapters`);
    expect(names).toEqual([...upward, ...siblings, 'no-runtime-cycles', ...contextRules(readContextMap()).map((rule) => rule.name), ...MODULE_RULES.map((rule) => rule.id)]);
  });

  it('detects cycles on the real graph once the type-only filter is lifted, so the cycle rule is wired', async () => {
    const options = await loadCruiseOptions();
    const anyCycle = { name: 'any-cycle', severity: 'error', from: { path: '^src/' }, to: { circular: true } };
    const result = await cruiseSource({ ...options, ruleSet: { ...options.ruleSet, forbidden: [anyCycle] } });
    expect(result.summary.violations.length).toBeGreaterThan(0);
  }, simTimeout(CRUISE_SOLO_MS));

  describe('each failure mode is reported (synthetic inputs)', () => {
    it('reports a file in no layer, and an adapter file in exactly one group passes', () => {
      expect(layerAssignmentProblems(['src/unmapped.ts'])).toEqual([
        expect.stringMatching(/^src\/unmapped\.ts: belongs to 0 layers/),
      ]);
      expect(layerAssignmentProblems(['src/adapters/ui/panel.ts', 'src/systems/combat.ts', 'src/main.ts'])).toEqual([]);
    });

    it('places notification routes in the application layer, not the ui adapter', () => {
      expect(layerAssignmentProblems(['src/application/notification-routes/route.ts'])).toEqual([]);
      expect(layersOf('src/application/notification-routes/route.ts')).toEqual(['application']);
      expect(adapterGroupsOf('src/application/notification-routes/route.ts')).toEqual([]);
    });

    it('reports a new violation and a fixed violation still listed in the baseline', () => {
      const known = violation('layer-domain-not-to-adapters', 'src/systems/a.ts', 'src/adapters/ui/b.ts');
      const fresh = violation('layer-domain-not-to-adapters', 'src/systems/c.ts', 'src/adapters/ui/d.ts');
      expect(baselineProblems([known, fresh], [known])).toEqual([expect.stringMatching(/^new violation .*src\/systems\/c\.ts/)]);
      expect(baselineProblems([], [known])).toEqual([expect.stringMatching(/^fixed but still in the baseline .*src\/systems\/a\.ts/)]);
    });

    it('pruning removes fixed entries and never adds a current violation', () => {
      const known = violation('layer-domain-not-to-adapters', 'src/systems/a.ts', 'src/adapters/ui/b.ts');
      const fixed = violation('layer-domain-not-to-adapters', 'src/systems/e.ts', 'src/adapters/ui/f.ts');
      const fresh = violation('layer-domain-not-to-adapters', 'src/systems/c.ts', 'src/adapters/ui/d.ts');
      expect(prunedBaseline([known, fresh], [known, fixed])).toEqual([known]);
    });

    it('guard mode keeps shape, layer and new-violation problems and drops every hygiene problem', () => {
      const parts = {
        shape: ['shape'], layers: ['layers'], newViolations: ['new violation'],
        rot: ['rot'], emptyGroups: ['empty group'], unusedSelectors: ['unused selector'], staleBaseline: ['stale baseline'],
      };
      expect(architectureProblems(parts, { guard: true })).toEqual(['shape', 'layers', 'new violation']);
      expect(architectureProblems(parts, { guard: false })).toEqual([
        'shape', 'layers', 'new violation', 'rot', 'empty group', 'unused selector', 'stale baseline',
      ]);
    });

    it('reports a rule whose from or to selects no source file', () => {
      const rule = { name: 'ghost', from: { path: '^src/ghost/' }, to: { path: '^src/adapters/ui/' } };
      expect(unusedSelectorProblems([rule], ['src/adapters/ui/panel.ts'])).toEqual(['ghost: its from matches no source file']);
    });
  });
});

describe('#2056 C0: proposed domain context map', () => {
  const edge = (from: string, to: string) => ({ from, to });
  const map = (overrides: Partial<ContextMap> = {}): ContextMap => ({
    sharedState: 'src/core/',
    contexts: [
      { name: 'low', holds: 'reads', dependsOn: [], files: ['low.ts'] },
      { name: 'high', holds: 'commands', dependsOn: ['low'], files: ['high.ts'] },
    ],
    leaving: [{ to: 'kernel', files: ['helper.ts'] }],
    backlog: [{ from: 'low', to: 'high', imports: [{ from: 'low.ts', to: 'high.ts', cut: 'read-down' }] }],
    ...overrides,
  });
  const files = ['low.ts', 'high.ts', 'helper.ts'];
  const edges = [edge('high.ts', 'low.ts'), edge('low.ts', 'high.ts'), edge('low.ts', 'high.ts'), edge('low.ts', 'helper.ts')];

  it('the checked-in map is acyclic, assigns each file once and lists only upward pairs as backlog', () => {
    expect(contextMapShapeProblems(readContextMap())).toEqual([]);
  });

  it('counts each import once and separates downward from upward pairs', () => {
    const report = contextGraphReport(map(), files, edges);
    expect(report.imports).toBe(2);
    expect(report.pairs).toBe(2);
    expect(report.twoWay.map((pair) => `${pair.from}>${pair.to}`)).toEqual(['low>high']);
    expect(report.contexts.map(({ name, dependsOn, usedBy }) => [name, dependsOn, usedBy])).toEqual([['low', 0, 1], ['high', 1, 0]]);
    expect(report.drift).toEqual([]);
  });

  it('reports every way the map can differ from the source', () => {
    expect(contextGraphReport(map(), ['low.ts', 'high.ts', 'new.ts'], []).drift).toEqual([
      'new.ts: in no context',
      'helper.ts: listed but not a domain file',
      'high -> low: declared but unused',
      'low.ts -> high.ts: backlog import no longer exists',
    ]);
    const undeclared = map({ backlog: [], contexts: map().contexts.map((context) => ({ ...context, dependsOn: [] })) });
    expect(contextGraphReport(undeclared, files, edges).drift).toEqual([
      'high -> low: undeclared dependency',
      'low.ts -> high.ts: upward import missing from the backlog',
    ]);
  });

  it('rejects a cyclic, ambiguous or misfiled map', () => {
    const broken = map({
      contexts: [
        { name: 'low', holds: 'reads', dependsOn: ['high', 'ghost'], files: ['low.ts'] },
        { name: 'high', holds: 'commands', dependsOn: [], files: ['high.ts', 'low.ts'] },
      ],
      backlog: [{ from: 'high', to: 'low', imports: [{ from: 'high.ts', to: 'low.ts', cut: 'ignore' }] }],
    });
    expect(contextMapShapeProblems(broken)).toEqual([
      'low.ts: assigned twice',
      'low: depends on high, which is not below it',
      'low: unknown context ghost',
      'backlog high -> low: points down, so it belongs in dependsOn',
      'backlog high.ts -> low.ts: unknown cut ignore',
    ]);
  });
});
