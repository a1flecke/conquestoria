import { runAICampaign } from './ai-playability-fixture';
import type { CampaignRoundSample } from './campaign-sample';

let cached: readonly CampaignRoundSample[] | undefined;

/**
 * The one bounded campaign the fallback evidence is measured on (fixed seed; no wall-clock input). Played once per test
 * file and shared (#2305); each file has its own module instance, so the control's mocked campaign stays its own.
 */
export function runContinuityCampaign(): readonly CampaignRoundSample[] {
  return (cached ??= playContinuityCampaign());
}

function playContinuityCampaign(): CampaignRoundSample[] {
  const samples: CampaignRoundSample[] = [];
  runAICampaign({
    seed: 'continuity-baseline',
    challenge: 'standard',
    turns: 60,
    mapSize: 'small',
    humanCount: 1,
    aiCount: 2,
    personalitySet: ['expansionist', 'diplomatic'],
    observe: sample => samples.push(sample),
  });
  return samples;
}
