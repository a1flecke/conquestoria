import { describe, expect, it } from 'vitest';
import type { AIDecisionTrace } from '@/engine/ai/ai-decision-trace';
import { firstSimulationDivergence } from '../helpers/deterministic-state';
import { simTimeout } from '../helpers/sim-timeout';
import { runAICampaign } from './ai-playability-fixture';
import type { CampaignRoundSample } from './campaign-sample';
import {
  AI_COMPARATIVE_TIMING_BUDGETS,
  decomposeVitestRunTimings,
  MIN_LOCAL_BASELINE_RUNS,
  parseVitestDurationLine,
  summarizeCampaignTimings,
  summarizeComparableRuns,
  summarizeWorkloadCounts,
  timingStats,
  type CampaignTimingsInput,
  type ComparableRunSample,
} from './campaign-timings';
import { buildDeterministicArtifact, serializeDeterministicArtifact } from './long-horizon/campaign-report';

function entry(scenario: string, majorAI: number[], overrides: Partial<CampaignTimingsInput> = {}): CampaignTimingsInput {
  return {
    scenario,
    elapsedMs: 1000,
    roundDurationsMs: majorAI.map(ms => ms * 4),
    gameRoundDurationsMs: majorAI.map(ms => ms * 3),
    majorAIDurationsMs: majorAI,
    worldDurationsMs: majorAI.map(ms => ms * 2),
    ...overrides,
  };
}

describe('campaign timing stats', () => {
  it('takes nearest-rank percentiles, the maximum, total and sample count', () => {
    const values = Array.from({ length: 20 }, (_, index) => index + 1);
    expect(timingStats(values)).toEqual({ sampleCount: 20, median: 10, p95: 19, max: 20, total: 210 });
  });

  it('is zero for no rounds rather than undefined', () => {
    expect(timingStats([])).toEqual({ sampleCount: 0, median: 0, p95: 0, max: 0, total: 0 });
    expect(summarizeWorkloadCounts([])).toEqual({ sampleCount: 0, start: 0, end: 0, median: 0, max: 0 });
    expect(summarizeWorkloadCounts([8, 40, 20])).toEqual({ sampleCount: 3, start: 8, end: 20, median: 20, max: 40 });
    expect(MIN_LOCAL_BASELINE_RUNS).toBe(3);
  });
});

describe('campaign timing summary and disjoint phase accounting (#2444)', () => {
  it('reports each scenario, sample counts and the share of time the harness spends outside the game', () => {
    const summary = summarizeCampaignTimings([entry('a', [1, 2, 3])]);
    expect(summary.byScenario[0]).toMatchObject({
      scenario: 'a',
      rounds: 3,
      majorAI: { sampleCount: 3, median: 2, total: 6 },
      gameRound: { sampleCount: 3, total: 18 },
      fixtureRound: { sampleCount: 3, total: 24 },
      harnessShare: 0.25,
    });
  });

  it('separates nested game spans, setup, observer, save/reload, reporting and queue wait without double counting', () => {
    // Known nested spans per round (2 rounds):
    //   Round 1: majorAI=10, world=5, otherGame=2 -> gameRound=17; fixtureChecks=3 -> fixtureRound=20; observer=4; saveReload=6
    //   Round 2: majorAI=20, world=8, otherGame=2 -> gameRound=30; fixtureChecks=5 -> fixtureRound=35; observer=6; saveReload=0
    // Setup & post-loop: worldgen=100, snapshotRestore=0, fixtureSetup=15, postLoopChecks=5, reporting=25
    // Queue wait (separate): 500
    // Disjoint active total MUST be: 100 + 0 + 15 + (10+20) + (5+8) + (2+2) + (3+5) + (4+6) + (6+0) + 5 + 25 = 216ms
    // (never double-counting gameRound=47 or fixtureRound=55 on top of their children!).
    const summary = summarizeCampaignTimings([{
      scenario: 'lh-nested-test',
      challenge: 'standard',
      mapSize: 'small',
      roundRange: { start: 46, end: 47 },
      elapsedMs: 71,
      queueWaitMs: 500,
      worldgenMs: 100,
      snapshotRestoreMs: 0,
      fixtureSetupMs: 15,
      postLoopChecksMs: 5,
      reportingMs: 25,
      inGameInstrumentationActive: true,
      roundDurationsMs: [20, 35],
      gameRoundDurationsMs: [17, 30],
      majorAIDurationsMs: [10, 20],
      worldDurationsMs: [5, 8],
      otherGameDurationsMs: [2, 2],
      fixtureChecksDurationsMs: [3, 5],
      observerDurationsMs: [4, 6],
      saveReloadDurationsMs: [6, 0],
      roundUnitCounts: [24, 28],
      roundCityCounts: [8, 9],
    }]);

    const sc = summary.byScenario[0]!;
    expect(sc.phases).toEqual({
      queueWaitMs: 500,
      worldgenMs: 100,
      snapshotRestoreMs: 0,
      fixtureSetupMs: 15,
      majorAIMs: 30,
      worldMs: 13,
      otherGameMs: 4,
      fixtureChecksMs: 8,
      observerMs: 10,
      saveReloadMs: 6,
      postLoopChecksMs: 5,
      reportingMs: 25,
      activeTotalMs: 216,
      totalWithQueueMs: 716,
    });
    expect(sc.workload).toEqual({
      seed: 'lh-nested-test',
      challenge: 'standard',
      mapSize: 'small',
      roundRange: { start: 46, end: 47 },
      rounds: 2,
      units: { sampleCount: 2, start: 24, end: 28, median: 24, max: 28 },
      cities: { sampleCount: 2, start: 8, end: 9, median: 8, max: 9 },
    });
    expect(sc.inGameInstrumentationActive).toBe(true);
  });

  it('pools every round of every scenario for the matrix, so a longer campaign weighs more', () => {
    const summary = summarizeCampaignTimings([entry('short', [100]), entry('long', [1, 1, 1, 1])]);
    expect(summary.matrix.rounds).toBe(5);
    expect(summary.matrix.scenarioCount).toBe(2);
    expect(summary.matrix.majorAI.sampleCount).toBe(5);
    expect(summary.matrix.majorAI.median).toBe(1);
    expect(summary.matrix.majorAI.max).toBe(100);
    expect(summary.matrix.elapsedMs).toBe(2000);
  });

  it('refuses an artifact whose span series do not cover every round', () => {
    expect(() => summarizeCampaignTimings([entry('a', [1, 2], { worldDurationsMs: [1] })]))
      .toThrow(/worldDurationsMs has 1 rounds/);
    expect(() => summarizeCampaignTimings([entry('a', [1, 2], { observerDurationsMs: [1] })]))
      .toThrow(/observerDurationsMs has 1 rounds/);
  });
});

describe('Vitest nested span decomposition (#2444)', () => {
  it('parses Vitest Duration lines (including ANSI color codes) and avoids double-counting transform inside import', () => {
    const rawOutput = [
      ' \u001b[2mTest Files\u001b[22m  1 passed (1)',
      ' \u001b[2mDuration\u001b[22m  14.89s \u001b[2m(transform 3.20s, setup 400ms, import 8.53s, tests 5.10s, environment 0ms)\u001b[22m',
    ].join('\n');

    const parsed = parseVitestDurationLine(rawOutput);
    expect(parsed).toEqual({
      durationMs: 14_890,
      transformMs: 3_200,
      setupMs: 400,
      importMs: 8_530,
      testsMs: 5_100,
      environmentMs: 0,
    });

    // Total wall = 17_890ms, of which 2_000ms was scheduler queue wait and 1_000ms was outer Node/Yarn startup.
    // Active process wall = 15_890ms; Vitest Duration = 14_890ms; tests = 5_100ms; Vitest import/setup wall = 9_790ms.
    // Transform (3_200ms) is nested inside import (8_530ms) and MUST NOT be added onto activeTotalMs!
    const breakdown = decomposeVitestRunTimings({
      totalWallMs: 17_890,
      queueWaitMs: 2_000,
      vitest: parsed!,
    });
    expect(breakdown).toEqual({
      queueWaitMs: 2_000,
      processStartupMs: 1_000,
      vitestImportAndSetupWallMs: 9_790,
      activeTestsWallMs: 5_100,
      activeTotalMs: 15_890,
      totalWithQueueMs: 17_890,
      nestedVitestSpans: {
        transformMs: 3_200,
        setupMs: 400,
        importMs: 8_530,
        workerSummedTestsMs: 5_100,
        environmentMs: 0,
        importAndSetupExTransformMs: 5_730,
      },
    });
    expect(breakdown.processStartupMs + breakdown.vitestImportAndSetupWallMs + breakdown.activeTestsWallMs)
      .toBe(breakdown.activeTotalMs);
  });

  it('caps worker-summed tests time to Vitest wall duration when multiple workers overlap', () => {
    // 2 workers ran 8s of tests each (16s worker-summed) inside a 10s Vitest wall Duration.
    const breakdown = decomposeVitestRunTimings({
      totalWallMs: 11_000,
      queueWaitMs: 500,
      vitest: { durationMs: 10_000, transformMs: 2_000, setupMs: 300, importMs: 4_000, testsMs: 16_000, environmentMs: 0 },
    });
    expect(breakdown.activeTestsWallMs).toBe(10_000);
    expect(breakdown.vitestImportAndSetupWallMs).toBe(0);
    expect(breakdown.processStartupMs).toBe(500);
    expect(breakdown.activeTotalMs).toBe(10_500);
    expect(breakdown.totalWithQueueMs).toBe(11_000);
    expect(breakdown.nestedVitestSpans.workerSummedTestsMs).toBe(16_000);
  });

  it('aggregates at least three comparable runs with separate queue wait and detects comparability mismatches', () => {
    const makeRun = (activeMs: number, queueMs: number, cacheState: 'cold' | 'warm' = 'warm'): ComparableRunSample => ({
      environment: {
        sourceRevision: '45f19da',
        dirtyTree: false,
        nodeVersion: 'v26.4.0',
        workerConfig: 'maxWorkers=1 pool=threads',
        cacheState,
        cpuCount: 4,
        loadAvg1m: 0.4,
        loadAvg5m: 0.3,
      },
      breakdown: decomposeVitestRunTimings({
        totalWallMs: activeMs + queueMs,
        queueWaitMs: queueMs,
        vitest: { durationMs: activeMs - 500, transformMs: 200, setupMs: 100, importMs: 1000, testsMs: activeMs - 2000, environmentMs: 0 },
      }),
    });

    const ok = summarizeComparableRuns([makeRun(5000, 100), makeRun(7000, 300), makeRun(6000, 200)]);
    expect(ok.sampleCount).toBe(3);
    expect(ok.meetsMinimumRuns).toBe(true);
    expect(ok.comparable).toBe(true);
    expect(ok.queueWaitMs).toMatchObject({ sampleCount: 3, median: 200, max: 300 });
    expect(ok.activeTotalMs).toMatchObject({ sampleCount: 3, median: 6000, max: 7000 });

    const mixed = summarizeComparableRuns([makeRun(5000, 0, 'cold'), makeRun(4000, 0, 'warm')]);
    expect(mixed.meetsMinimumRuns).toBe(false);
    expect(mixed.comparable).toBe(false);
    expect(mixed.comparabilityMismatches).toEqual(['run 2: cacheState differs']);
  });

  it('keeps targeted-feedback and full-workload comparative budgets separate and non-gating', () => {
    const targeted = AI_COMPARATIVE_TIMING_BUDGETS.filter(b => b.category === 'targeted-feedback');
    const full = AI_COMPARATIVE_TIMING_BUDGETS.filter(b => b.category === 'full-workload');
    expect(targeted.length).toBeGreaterThanOrEqual(3);
    expect(full.length).toBeGreaterThanOrEqual(2);
    expect(AI_COMPARATIVE_TIMING_BUDGETS.every(b => b.enforcedInGameplayTests === false)).toBe(true);
  });
});

describe('timing instrumentation determinism (#2444)', () => {
  it('enabling timing leaves deterministic state, AI traces and campaign artifacts byte-identical', () => {
    const baseOptions = {
      seed: 'timing-determinism-2444',
      challenge: 'standard' as const,
      turns: 3,
      mapSize: 'small' as const,
      humanCount: 1,
      aiCount: 1,
      personalitySet: ['aggressive' as const],
      aiPlaysHumanSeats: true,
    };

    const runWith = (collectTimings: boolean) => {
      const samples: CampaignRoundSample[] = [];
      const tracesByRound: Array<readonly AIDecisionTrace[]> = [];
      const result = runAICampaign({
        ...baseOptions,
        collectTimings,
        observe: sample => samples.push(sample),
        onRoundTraces: (_round, traces) => tracesByRound.push(traces),
      });
      const artifact = serializeDeterministicArtifact(buildDeterministicArtifact({
        scenario: {
          seed: baseOptions.seed,
          challenge: baseOptions.challenge,
          mapSize: baseOptions.mapSize,
          humanCount: baseOptions.humanCount,
          aiCount: baseOptions.aiCount,
          turns: baseOptions.turns,
          personalities: baseOptions.personalitySet,
          lateEra: false,
          stopOnGameOver: false,
          aiPlaysHumanSeats: true,
        },
        samples,
        termination: result.termination,
        saveReloadRounds: result.saveReloadRounds,
        timings: {
          roundDurationsMs: result.metrics.roundDurationsMs,
          gameRoundDurationsMs: result.metrics.gameRoundDurationsMs,
          majorAIDurationsMs: result.metrics.majorAIDurationsMs,
          worldDurationsMs: result.metrics.worldDurationsMs,
          elapsedMs: result.metrics.elapsedMs,
        },
        repeatedJourneyRefusals: result.metrics.repeatedJourneyRefusals,
        finalState: result.finalState,
      }));
      return { result, samples, tracesByRound, artifact };
    };

    const disabled = runWith(false);
    const enabled = runWith(true);

    // Deterministic state, AI decision traces, samples, termination and campaign artifact must be identical.
    expect(firstSimulationDivergence(disabled.result.finalState, enabled.result.finalState)).toBeNull();
    expect(enabled.tracesByRound).toEqual(disabled.tracesByRound);
    expect(enabled.samples).toEqual(disabled.samples);
    expect(enabled.result.termination).toEqual(disabled.result.termination);
    expect(enabled.artifact).toBe(disabled.artifact);

    // Disabled run records no wall-clock timings; enabled run records disjoint spans and workload counts.
    expect(disabled.result.metrics.roundDurationsMs).toEqual([]);
    expect(disabled.result.metrics.elapsedMs).toBe(0);
    expect(enabled.result.metrics.roundDurationsMs).toHaveLength(3);
    expect(enabled.result.metrics.otherGameDurationsMs).toHaveLength(3);
    expect(enabled.result.metrics.fixtureChecksDurationsMs).toHaveLength(3);
    expect(enabled.result.metrics.observerDurationsMs).toHaveLength(3);
    expect(enabled.result.metrics.saveReloadDurationsMs).toHaveLength(3);
    expect(enabled.result.metrics.roundUnitCounts).toHaveLength(3);
    expect(enabled.result.metrics.roundCityCounts).toHaveLength(3);
    expect(enabled.result.metrics.roundRange).toEqual({ start: 1, end: 3 });
  }, simTimeout(5_000)); // 2 x 3-round small-map campaign (~1.2s solo; 3x headroom via simTimeout)
});

