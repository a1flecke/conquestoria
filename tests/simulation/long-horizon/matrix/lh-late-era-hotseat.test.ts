import { expect, it } from 'vitest';
import { firstSimulationDivergence } from '../../../helpers/deterministic-state';
import { testCampaign, VERIFICATION_DIR } from '../campaign-matrix';
import { writeCampaignArtifacts } from '../campaign-report';
import { runScenario, scenarioBySeed, SCENARIO_TIMEOUT_MS } from '../campaign-scenarios';

const campaign = testCampaign('lh-late-era-hotseat');

// #1092 fixed a territory-recompute divergence this test used to catch (a contested border tile freezing to its previous
// owner across a save/reload); it uncovered `nationalProjectChoices` (#1098) and `pirates.intelByCiv` (#1099), fixed too.
it('lh-late-era-hotseat: save/reload mid-campaign continues equivalently', () => {
  const continued = runScenario(scenarioBySeed('lh-late-era-hotseat'), { saveReloadAfterRounds: [100, 200] });

  writeCampaignArtifacts(VERIFICATION_DIR, {
    ...continued,
    scenario: { ...continued.scenario, seed: `${continued.scenario.seed}-savereload` },
  });
  expect(continued.saveReloadRounds).toEqual([100, 200]);

  const divergence = firstSimulationDivergence(continued.finalState, campaign().finalState);
  expect(divergence, `save/reload must preserve authoritative state exactly (divergence: ${divergence})`).toBeNull();
}, SCENARIO_TIMEOUT_MS * 2);
