import { describe, expect, it } from 'vitest';
import { ADAPTER_GROUPS, LAYERS } from '../../../architecture/layers.mjs';
import { MODULE_RULES } from '../../../architecture/module-rules.mjs';
import {
  baselineProblems,
  checkArchitecture,
  cruiseSource,
  layerAssignmentProblems,
  loadCruiseOptions,
  prunedBaseline,
  unusedSelectorProblems,
} from '../../../scripts/architecture/dependency-check.mjs';
import { simTimeout } from '../../helpers/sim-timeout';

const CRUISE_SOLO_MS = 5_000;

const violation = (rule: string, from: string, to: string) => ({ rule: { name: rule, severity: 'error' }, from, to });

describe('#2056 A1: dependency-cruiser layer rules', () => {
  it('finds no dependency violation outside the known-violations baseline, and no stale baseline entry', async () => {
    expect(await checkArchitecture()).toEqual([]);
  }, simTimeout(CRUISE_SOLO_MS));

  it('forbids every upward layer edge and every adapter-to-adapter edge, then applies every module rule', async () => {
    const options = await loadCruiseOptions();
    const names = options.ruleSet.forbidden.map((rule: { name: string }) => rule.name);
    const upward = LAYERS.flatMap((lower) =>
      LAYERS.filter((higher) => higher.rank > lower.rank).map((higher) => `layer-${lower.name}-not-to-${higher.name}`),
    );
    const siblings = ADAPTER_GROUPS.map((group) => `adapter-${group.name}-not-to-other-adapters`);
    expect(names).toEqual([...upward, ...siblings, 'no-runtime-cycles', ...MODULE_RULES.map((rule) => rule.id)].filter((name) => name !== 'layer-domain-not-to-adapters'));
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
      expect(layerAssignmentProblems(['src/ui/panel.ts', 'src/systems/combat.ts', 'src/main.ts'])).toEqual([]);
    });

    it('places notification routes in the application layer, not the ui adapter', () => {
      expect(layerAssignmentProblems(['src/ui/notification-routes/route.ts'])).toEqual([]);
      const group = ADAPTER_GROUPS.find((candidate) => candidate.name === 'ui');
      expect(group?.pathNot).toContain('^src/ui/notification-routes/');
    });

    it('reports a new violation and a fixed violation still listed in the baseline', () => {
      const known = violation('layer-domain-not-to-adapters', 'src/systems/a.ts', 'src/ui/b.ts');
      const fresh = violation('layer-domain-not-to-adapters', 'src/systems/c.ts', 'src/ui/d.ts');
      expect(baselineProblems([known, fresh], [known])).toEqual([expect.stringMatching(/^new violation .*src\/systems\/c\.ts/)]);
      expect(baselineProblems([], [known])).toEqual([expect.stringMatching(/^fixed but still in the baseline .*src\/systems\/a\.ts/)]);
    });

    it('pruning removes fixed entries and never adds a current violation', () => {
      const known = violation('layer-domain-not-to-adapters', 'src/systems/a.ts', 'src/ui/b.ts');
      const fixed = violation('layer-domain-not-to-adapters', 'src/systems/e.ts', 'src/ui/f.ts');
      const fresh = violation('layer-domain-not-to-adapters', 'src/systems/c.ts', 'src/ui/d.ts');
      expect(prunedBaseline([known, fresh], [known, fixed])).toEqual([known]);
    });

    it('reports a rule whose from or to selects no source file', () => {
      const rule = { name: 'ghost', from: { path: '^src/ghost/' }, to: { path: '^src/ui/' } };
      expect(unusedSelectorProblems([rule], ['src/ui/panel.ts'])).toEqual(['ghost: its from matches no source file']);
    });
  });
});
