// Deterministic AI-round hotspot profiler (#1956).
// Lives under tests/perf/report/ so it runs only under vitest.perf.config.ts (never in yarn test / CI).
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { buildPerfFixtures } from '../perf-areas';
import { withPerfProbe } from '../perf-probe';

function sortedTop(record: Record<string, number>, limit = 15): Array<[string, number]> {
  return Object.entries(record)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit);
}

describe('#1956 deterministic AI round hotspot attribution', () => {
  const fixtures = buildPerfFixtures();

  for (const tier of ['e1', 'e2'] as const) {
    it(`attributes cityYieldCalls, failedSearchPops, and whole-state clones on aiRound@${tier}`, () => {
      const state = fixtures[tier];
      const { counts } = withPerfProbe(() =>
        processNonHumanMajorRound(state, new EventBus()),
      );
      console.log(
        `[#1956 hotspot profile aiRound@${tier}]`,
        JSON.stringify(
          {
            cityYieldCalls: counts.cityYieldCalls,
            cityYieldCallsBySite: Object.fromEntries(sortedTop(counts.cityYieldCallsBySite)),
            failedSearches: counts.failedSearches,
            failedSearchPops: counts.failedSearchPops,
            failedSearchPopsBySite: Object.fromEntries(sortedTop(counts.failedSearchPopsBySite)),
            failedSearchesBySite: Object.fromEntries(sortedTop(counts.failedSearchesBySite)),
            structuredCloneWholeState: counts.structuredCloneWholeState,
            structuredCloneWholeStateBySite: Object.fromEntries(sortedTop(counts.structuredCloneWholeStateBySite)),
          },
          null,
          2,
        ),
      );
      expect(counts.cityYieldCalls).toBeGreaterThan(0);
    }, 30_000);
  }
});
