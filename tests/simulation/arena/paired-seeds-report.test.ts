import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AIQualityScorecard } from '../ai-quality-scorecard';
import { comparePairedScorecards, formatPairedComparison, type ScorecardPair } from '../paired-seeds';
import { pairedResultDir, pairedResultName, planPairedCampaigns, readPairedSettings, splitFinishedCampaigns } from '../paired-seeds-plan';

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
    const dirs = { baseline: pairedResultDir('baseline'), current: pairedResultDir('current') };
    const { both, leftOut } = splitFinishedCampaigns(planPairedCampaigns(settings), (side, campaign) =>
      existsSync(resolve(dirs[side], pairedResultName(campaign))));
    expect(both.length, `no campaign was finished by both revisions; unfinished: ${leftOut.join(', ')}`).toBeGreaterThan(0);

    const pairs = both.map((campaign): ScorecardPair => ({
      scenario: campaign.scenario,
      variant: campaign.variant,
      baseline: readScorecard(resolve(dirs.baseline, pairedResultName(campaign))),
      current: readScorecard(resolve(dirs.current, pairedResultName(campaign))),
    }));
    const comparison = comparePairedScorecards(pairs);
    const baseline = JSON.parse(readFileSync(resolve(process.cwd(), '.verification/arena-baseline/baseline.json'), 'utf8')) as { sha: string };
    mkdirSync(REPORT_DIR, { recursive: true });
    writeFileSync(resolve(REPORT_DIR, 'report.json'), `${JSON.stringify({ baseline: baseline.sha, settings, leftOut, comparison }, null, 2)}\n`);
    const shortened = settings.rounds === null ? '' : ` **Only ${settings.rounds} rounds each: a trial of the tool, not a measurement.**`;
    const unfinished = leftOut.length === 0 ? '' : ` **Left out, not finished by: ${leftOut.join(', ')}.**`;
    writeFileSync(resolve(REPORT_DIR, 'report.md'),
      `Baseline ${baseline.sha.slice(0, 9)}, ${settings.scenarios.length} campaigns x ${settings.seedsPerScenario} seeds.${shortened}${unfinished}\n\n${formatPairedComparison(comparison)}\n`);
  });
});
