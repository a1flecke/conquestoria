import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { emptyUsage, mergeUsage, type Usage } from '../ai-action-usage';
import type { AIQualityScorecard } from '../ai-quality-scorecard';
import { campaignUsageFailures } from '../ai-usage-policy';
import type { CampaignReport } from './campaign-analysis';
import type { ScenarioRun } from './campaign-report';
import { LONG_HORIZON_SCENARIOS } from './campaign-scenarios';

/**
 * #2313: reads what a finished suite left under `.verification/`, checks what no single campaign can, and prints how the
 * AI played. The findings and the mistake index are for reading: they never fail the run (`campaign-gates.ts`).
 *
 * `run-ai-long-horizon.sh` runs it after the last campaign. When the suite was played in pieces
 * (`yarn test:ai-long -t <seed>`), run it by hand:
 *
 *   CAMPAIGN_REPORT_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run --config vitest.long-horizon.config.ts \
 *     --disableConsoleIntercept tests/simulation/long-horizon/campaign-suite-report.test.ts
 */

const VERIFICATION = resolve(process.cwd(), '.verification');

interface Artifact { report: CampaignReport; scorecard: AIQualityScorecard; termination: ScenarioRun['termination'] }

const read = <T>(path: string): T => JSON.parse(readFileSync(resolve(VERIFICATION, path), 'utf8')) as T;

describe.skipIf(!process.env.CAMPAIGN_REPORT_FROM_ARTIFACTS)('long-horizon suite report (#2313)', () => {
  it('has an artifact of every campaign', () => {
    const missing = LONG_HORIZON_SCENARIOS.map(({ seed }) => seed)
      .filter(seed => !existsSync(resolve(VERIFICATION, 'ai-long-horizon', `${seed}.json`)));
    expect(missing, 'play these first (yarn test:ai-long -t <seed>)').toEqual([]);
  });

  it('the AI used every action family it must, within its refusal limits', () => {
    const totals = emptyUsage();
    for (const { seed } of LONG_HORIZON_SCENARIOS) mergeUsage(totals, read<Usage>(`ai-action-usage/long/${seed}.json`));
    expect(campaignUsageFailures('long', totals)).toEqual([]);
  });

  it('prints how the AI played', () => {
    const lines = LONG_HORIZON_SCENARIOS.map(({ seed, turns }) => {
      const { report, scorecard, termination } = read<Artifact>(`ai-long-horizon/${seed}.json`);
      const end = termination.reason === 'victory' ? `, won by ${termination.winner} (${termination.gameOverReason})` : '';
      return [
        `${seed}: ${termination.roundsCompleted} of ${turns} rounds${end}, mistake index ${scorecard.mistakeIndex}`,
        ...report.findings.map(({ code, civId, firstRound, lastRound, detail }) =>
          `  ${code} ${civId ?? ''} rounds ${firstRound}-${lastRound}: ${detail}`),
      ].join('\n');
    });
    expect(lines).toHaveLength(LONG_HORIZON_SCENARIOS.length);
    console.log(`Long-horizon campaigns, for reading and not a gate:\n${lines.join('\n')}`);
  });
});
