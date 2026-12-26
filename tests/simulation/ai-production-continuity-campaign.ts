import { runAICampaign } from './ai-playability-fixture';
import type { CampaignRoundSample } from './campaign-sample';

let cached: readonly CampaignRoundSample[] | undefined;

/**
 * The one bounded campaign the fallback evidence is measured on (fixed seed; no wall-clock input). Played once per test
 * file and shared (#2305); each file has its own module instance, so the control's mocked campaign stays its own, and
 * asks for fewer rounds: it only has to show that the evidence changes.
 */
export function runContinuityCampaign(turns = 60): readonly CampaignRoundSample[] {
  return (cached ??= playContinuityCampaign(turns));
}

function playContinuityCampaign(turns: number): CampaignRoundSample[] {
  const samples: CampaignRoundSample[] = [];
  runAICampaign({
    seed: 'continuity-baseline',
    challenge: 'standard',
    turns,
    mapSize: 'small',
    humanCount: 1,
    aiCount: 2,
    personalitySet: ['expansionist', 'diplomatic'],
    observe: sample => samples.push(sample),
  });
  return samples;
}
