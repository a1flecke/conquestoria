import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scoreAIQuality } from '../ai-quality-scorecard';
import { runScenario, scenarioBySeed, SCENARIO_TIMEOUT_MS } from '../long-horizon/campaign-scenarios';
import {
  pairedResultDir,
  pairedResultName,
  planPairedCampaigns,
  readPairedSettings,
  type PairedSide,
} from '../paired-seeds-plan';

/** Vitest runs files, not tests, side by side: each worker file plays every n-th campaign. */
const PAIRED_WORKERS = 3;

/**
 * Plays one worker's share of the campaigns for the revision named by `PAIRED_SEEDS_SIDE`, skipping any that already
 * have a result. Without that variable (`yarn test:arena`) the worker is skipped.
 */
export function definePairedSeedsWorker(worker: number): void {
  const side = process.env.PAIRED_SEEDS_SIDE;
  describe.skipIf(!side)(`paired seeds, worker ${worker + 1} of ${PAIRED_WORKERS} (#1934)`, () => {
    if (!side) return;
    if (side !== 'baseline' && side !== 'current') throw new Error(`PAIRED_SEEDS_SIDE must be baseline or current, not "${side}"`);
    const dir = pairedResultDir(side satisfies PairedSide);
    const share = planPairedCampaigns(readPairedSettings(process.env)).filter((_, i) => i % PAIRED_WORKERS === worker);
    // Vitest fails a file with no test in it; a small plan leaves some workers without a campaign.
    if (share.length === 0) it('has no campaign to play', () => expect(share).toEqual([]));
    for (const campaign of share) {
      const path = resolve(dir, pairedResultName(campaign));
      it(`${side}: ${campaign.scenario} ${campaign.variant}`, () => {
        if (existsSync(path)) return;
        const base = scenarioBySeed(campaign.scenario);
        const run = runScenario({
          ...base,
          // The map seed is what varies the game; `seed` alone is only a label where a scenario sets `mapSeed`.
          mapSeed: `${base.mapSeed ?? base.seed}-${campaign.variant}`,
          ...(campaign.rounds === null ? {} : { turns: campaign.rounds }),
        });
        // The files on disk may have been edited while this played, and a late import would have mixed the two.
        expect(pairedResultDir(side), 'src/ or the test harness changed during the run: start it again').toBe(dir);
        mkdirSync(dir, { recursive: true });
        const partial = `${path}.partial`;
        writeFileSync(partial, `${JSON.stringify({ campaign, rounds: run.samples.length, scorecard: scoreAIQuality(run.samples) }, null, 2)}\n`);
        renameSync(partial, path);
      }, SCENARIO_TIMEOUT_MS);
    }
  });
}
