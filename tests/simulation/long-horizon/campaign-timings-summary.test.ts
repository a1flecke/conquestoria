import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { summarizeCampaignTimings, type CampaignTimingsInput } from '../campaign-timings';
import { LONG_HORIZON_SCENARIOS } from './campaign-scenarios';

/**
 * #1934 Phase 0: roll every saved matrix timings file up into one wall-clock summary.
 *
 * Writes `.verification/ai-long-horizon/timings-summary.json`: per scenario and over the whole matrix, the median, p95,
 * maximum and total of the major civilizations' AI, the world turn, the game round and the fixture round (game plus
 * harness checks), and the harness's share. "2x faster" compares `matrix.majorAI.median` with the Phase 0 baseline
 * recorded on #1934. Wall-clock is machine-dependent: compare only runs on the same host with nothing else running.
 *
 * Opt-in (`CAMPAIGN_TIMINGS_FROM_ARTIFACTS=1`) for the same reason as `campaign-scorecard-summary.test.ts`.
 *
 *   CAMPAIGN_TIMINGS_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run \
 *     --config vitest.long-horizon.config.ts tests/simulation/long-horizon/campaign-timings-summary.test.ts
 */

const ARTIFACT_DIR = resolve(process.cwd(), '.verification/ai-long-horizon');

type TimingsFile = Omit<CampaignTimingsInput, 'scenario'> & { seed: string };

describe.skipIf(!process.env.CAMPAIGN_TIMINGS_FROM_ARTIFACTS)('campaign wall-clock over saved matrix timings (#1934, #2444)', () => {
  it('summarizes every scenario that has per-round spans and names the ones without', () => {
    const entries: CampaignTimingsInput[] = [];
    const missing: string[] = [];
    for (const scenario of LONG_HORIZON_SCENARIOS) {
      const path = resolve(ARTIFACT_DIR, `${scenario.seed}.timings.json`);
      const timings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as TimingsFile : null;
      if (!timings?.majorAIDurationsMs) {
        missing.push(scenario.seed);
        continue;
      }
      entries.push({
        ...timings,
        scenario: timings.seed,
        challenge: timings.challenge ?? scenario.challenge,
        mapSize: timings.mapSize ?? scenario.mapSize,
      });
    }
    expect(entries.length, 'no timings with per-round spans: run the matrix first (yarn test:ai-long)').toBeGreaterThan(0);
    // A partial matrix still summarizes, but names what it left out: compare two summaries only over the same scenarios.
    writeFileSync(
      resolve(ARTIFACT_DIR, 'timings-summary.json'),
      `${JSON.stringify({ missing, ...summarizeCampaignTimings(entries) }, null, 2)}\n`,
    );
  });
});
