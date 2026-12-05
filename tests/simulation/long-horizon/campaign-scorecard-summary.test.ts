import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { summarizeScorecards, type AIQualityScorecard, type ScorecardSummaryEntry } from '../ai-quality-scorecard';
import { LONG_HORIZON_SCENARIOS } from './campaign-scenarios';

/**
 * #1934 Phase 0: roll the AI Quality Scorecard of every saved matrix artifact up into one summary.
 *
 * Writes `.verification/ai-long-horizon/scorecard-summary.json` (deterministic: built only from the deterministic
 * artifacts). The "5x better decisions" target compares `matrix.mistakeIndex` in that file between the Phase 0
 * baseline and a later revision, both run with the same scorecard config.
 *
 * Opt-in (`CAMPAIGN_SCORECARD_FROM_ARTIFACTS=1`) for the same reason as `campaign-artifact-ratchet.test.ts`: it must
 * only read artifacts a finished run left behind, never race the matrix that is still writing them.
 *
 *   CAMPAIGN_SCORECARD_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run \
 *     --config vitest.long-horizon.config.ts tests/simulation/long-horizon/campaign-scorecard-summary.test.ts
 */

const ARTIFACT_DIR = resolve(process.cwd(), '.verification/ai-long-horizon');

interface Artifact { scenario: { seed: string; challenge: string }; scorecard?: AIQualityScorecard }

describe.skipIf(!process.env.CAMPAIGN_SCORECARD_FROM_ARTIFACTS)('AI Quality Scorecard over saved matrix artifacts (#1934)', () => {
  it('summarizes every scenario that has a scorecard', () => {
    const entries: ScorecardSummaryEntry[] = [];
    const missing: string[] = [];
    for (const scenario of LONG_HORIZON_SCENARIOS) {
      const path = resolve(ARTIFACT_DIR, `${scenario.seed}.json`);
      const artifact = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Artifact : null;
      if (!artifact?.scorecard) {
        missing.push(scenario.seed);
        continue;
      }
      entries.push({ scenario: artifact.scenario.seed, challenge: artifact.scenario.challenge, scorecard: artifact.scorecard });
    }
    expect(missing, 'these scenarios have no artifact with a scorecard: run them first (yarn test:ai-long -t <seed>)').toEqual([]);
    writeFileSync(resolve(ARTIFACT_DIR, 'scorecard-summary.json'), `${JSON.stringify(summarizeScorecards(entries), null, 2)}\n`);
  });
});
