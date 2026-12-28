import { describe, expect, it } from 'vitest';
import type { CampaignFinding } from './campaign-analysis';
import { campaignEndProblem, structuralFindings } from './campaign-gates';
import { LONG_HORIZON_SCENARIOS, scenarioBySeed } from './campaign-scenarios';

const finding = (code: CampaignFinding['code']): CampaignFinding =>
  ({ code, civId: 'ai-1', detail: 'x', firstRound: 10, lastRound: 60 });

describe('long-horizon sentinel (#2313)', () => {
  it('plays four campaigns that cover every tier, both map ends, a late start and a hot seat', () => {
    expect(LONG_HORIZON_SCENARIOS.map(scenario => scenario.seed))
      .toEqual(['lh-explorer-small', 'lh-standard-large', 'lh-veteran-large', 'lh-late-era-hotseat']);
    expect(new Set(LONG_HORIZON_SCENARIOS.map(scenario => scenario.challenge)))
      .toEqual(new Set(['explorer', 'standard', 'veteran']));
    expect(scenarioBySeed('lh-late-era-hotseat')).toMatchObject({ humanCount: 2, lateEra: true, turns: 250 });
  });

  it('keeps the campaigns the paired-seeds comparison plays, outside the suite', () => {
    for (const seed of ['lh-veteran-small', 'lh-hotseat-medium', 'lh-standard-medium']) {
      expect(scenarioBySeed(seed).seed).toBe(seed);
      expect(LONG_HORIZON_SCENARIOS.some(scenario => scenario.seed === seed)).toBe(false);
    }
  });

  it('gates on a broken game, not on how well the AI plays', () => {
    const all = (['eliminated-resurrection', 'plan-stuck', 'gold-hoard', 'tech-frozen', 'production-idle',
      'unit-count-runaway', 'stagnant-war', 'no-research-choice', 'expansion-frozen'] as const).map(finding);
    expect(structuralFindings(all).map(({ code }) => code)).toEqual(['eliminated-resurrection', 'plan-stuck']);
  });

  it('accepts a campaign won in its second half, and names one that ended before it covered anything', () => {
    const ended = (roundsCompleted: number, reason: 'victory' | 'turn-cap') =>
      campaignEndProblem({ seed: 'lh-x', turns: 300 }, { reason, roundsCompleted, gameOverReason: reason === 'victory' ? 'domination' : null });
    expect(ended(300, 'turn-cap')).toBeNull();
    expect(ended(174, 'victory')).toBeNull();
    expect(ended(150, 'victory')).toBeNull();
    expect(ended(149, 'victory')).toMatch(/lh-x ended after 149 of 300 rounds \(domination\)/);
    expect(ended(299, 'turn-cap')).toMatch(/stopped after 299 of 300 rounds without a victory/);
  });
});
