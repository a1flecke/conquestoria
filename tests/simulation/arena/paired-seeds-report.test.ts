import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AIQualityScorecard } from '../ai-quality-scorecard';
import { comparePairedScorecards, formatPairedComparison, type ScorecardPair } from '../paired-seeds';
import { pairedResultDir, pairedResultName, planPairedCampaigns, readPairedSettings } from '../paired-seeds-plan';

/**
 * Compares the saved games of both revisions (#1934). `scripts/run-paired-seeds.sh` runs it last, with
 * `PAIRED_SEEDS_REPORT=1`; it writes `.verification/paired-seeds/report.md` and `report.json`.
 */
const REPORT_DIR = resolve(process.cwd(), '.verification/paired-seeds');

function readScorecard(path: string): AIQualityScorecard {
  return (JSON.parse(readFileSync(path, 'utf8')) as { scorecard: AIQualityScorecard }).scorecard;
}

describe.skipIf(!process.env.PAIRED_SEEDS_REPORT)('paired seeds report (#1934)', () => {
  it('compares every campaign both revisions played', () => {
    const settings = readPairedSettings(process.env);
    const baselineDir = pairedResultDir('baseline');
    const currentDir = pairedResultDir('current');
    const campaigns = planPairedCampaigns(settings);
    const missing = campaigns.flatMap(campaign => [baselineDir, currentDir]
      .map(dir => resolve(dir, pairedResultName(campaign))).filter(path => !existsSync(path)));
    expect(missing, 'these games were not played by both revisions: run scripts/run-paired-seeds.sh again').toEqual([]);

    const pairs = campaigns.map((campaign): ScorecardPair => ({
      scenario: campaign.scenario,
      variant: campaign.variant,
      baseline: readScorecard(resolve(baselineDir, pairedResultName(campaign))),
      current: readScorecard(resolve(currentDir, pairedResultName(campaign))),
    }));
    const comparison = comparePairedScorecards(pairs);
    const baseline = JSON.parse(readFileSync(resolve(process.cwd(), '.verification/arena-baseline/baseline.json'), 'utf8')) as { sha: string };
    mkdirSync(REPORT_DIR, { recursive: true });
    writeFileSync(resolve(REPORT_DIR, 'report.json'), `${JSON.stringify({ baseline: baseline.sha, settings, comparison }, null, 2)}\n`);
    const shortened = settings.rounds === null ? '' : ` **Only ${settings.rounds} rounds each: a trial of the tool, not a measurement.**`;
    writeFileSync(resolve(REPORT_DIR, 'report.md'),
      `Baseline ${baseline.sha.slice(0, 9)}, ${settings.scenarios.length} campaigns x ${settings.seedsPerScenario} seeds.${shortened}\n\n${formatPairedComparison(comparison)}\n`);
  });
});
