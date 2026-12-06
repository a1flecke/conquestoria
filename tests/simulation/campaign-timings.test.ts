import { describe, expect, it } from 'vitest';
import { summarizeCampaignTimings, timingStats, type CampaignTimingsInput } from './campaign-timings';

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
  it('takes nearest-rank percentiles, the maximum and the total', () => {
    const values = Array.from({ length: 20 }, (_, index) => index + 1);
    expect(timingStats(values)).toEqual({ median: 10, p95: 19, max: 20, total: 210 });
  });

  it('is zero for no rounds rather than undefined', () => {
    expect(timingStats([])).toEqual({ median: 0, p95: 0, max: 0, total: 0 });
  });
});

describe('campaign timing summary', () => {
  it('reports each scenario and the share of time the harness spends outside the game', () => {
    const summary = summarizeCampaignTimings([entry('a', [1, 2, 3])]);
    expect(summary.byScenario[0]).toMatchObject({
      scenario: 'a', rounds: 3,
      majorAI: { median: 2, total: 6 },
      gameRound: { total: 18 },
      fixtureRound: { total: 24 },
      harnessShare: 0.25,
    });
  });

  it('pools every round of every scenario for the matrix, so a longer campaign weighs more', () => {
    const summary = summarizeCampaignTimings([entry('short', [100]), entry('long', [1, 1, 1, 1])]);
    expect(summary.matrix.rounds).toBe(5);
    expect(summary.matrix.majorAI.median).toBe(1);
    expect(summary.matrix.majorAI.max).toBe(100);
    expect(summary.matrix.elapsedMs).toBe(2000);
  });

  it('refuses an artifact whose span series do not cover every round', () => {
    expect(() => summarizeCampaignTimings([entry('a', [1, 2], { worldDurationsMs: [1] })]))
      .toThrow(/worldDurationsMs has 1 rounds/);
  });
});
