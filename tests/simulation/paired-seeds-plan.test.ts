import { describe, expect, it } from 'vitest';
import { scenarioBySeed } from './long-horizon/campaign-scenarios';
import { pairedResultDir, pairedResultName, planPairedCampaigns, readPairedSettings, splitFinishedCampaigns } from './paired-seeds-plan';

describe('paired-seed plan (#1934)', () => {
  it('plays three new seeds of each default campaign, every scenario before any second seed', () => {
    const plan = planPairedCampaigns(readPairedSettings({}));

    expect(plan).toHaveLength(15);
    expect(plan.slice(0, 5).map(campaign => campaign.variant)).toEqual(Array(5).fill('alt1'));
    expect(new Set(plan.map(pairedResultName)).size).toBe(15);
    for (const campaign of plan) expect(scenarioBySeed(campaign.scenario).seed).toBe(campaign.scenario);
  });

  it('files a shortened trial apart from full campaigns', () => {
    const [full] = planPairedCampaigns(readPairedSettings({}));
    const [trial] = planPairedCampaigns(readPairedSettings({ PAIRED_SEEDS_ROUNDS: '20' }));

    expect([full, trial].map(campaign => pairedResultName(campaign!)))
      .toEqual(['lh-explorer-small.alt1.json', 'lh-explorer-small.alt1.r20.json']);
  });

  it('compares only campaigns both revisions finished, and names the others', () => {
    const plan = planPairedCampaigns(readPairedSettings({ PAIRED_SEEDS_SCENARIOS: 'lh-explorer-small', PAIRED_SEEDS_COUNT: '3' }));

    const { both, leftOut } = splitFinishedCampaigns(plan, (side, campaign) =>
      campaign.variant === 'alt1' || (campaign.variant === 'alt2' && side === 'current'));

    expect(both.map(campaign => campaign.variant)).toEqual(['alt1']);
    expect(leftOut).toEqual(['lh-explorer-small alt2 (baseline)', 'lh-explorer-small alt3 (baseline and current)']);
  });

  it.each([
    [{ PAIRED_SEEDS_COUNT: '0' }, 'PAIRED_SEEDS_COUNT'],
    [{ PAIRED_SEEDS_COUNT: 'many' }, 'PAIRED_SEEDS_COUNT'],
    [{ PAIRED_SEEDS_ROUNDS: '1.5' }, 'PAIRED_SEEDS_ROUNDS'],
    [{ PAIRED_SEEDS_SCENARIOS: ' , ' }, 'names no scenario'],
    [{ PAIRED_SEEDS_SCENARIOS: 'lh-explorer-small,lh-explorer-small' }, 'twice'],
  ])('refuses %o', (env, message) => {
    expect(() => readPairedSettings(env)).toThrow(message);
  });

  it('files results by the content that made them, so the same code finds them again', () => {
    expect(pairedResultDir('current')).toBe(pairedResultDir('current'));
    expect(pairedResultDir('current')).toMatch(/\.verification\/paired-seeds\/[0-9a-f]{16}$/);
  });
});
