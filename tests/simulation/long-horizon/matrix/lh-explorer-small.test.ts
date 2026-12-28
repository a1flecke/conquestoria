import { expect, it } from 'vitest';
import { firstSimulationDivergence } from '../../../helpers/deterministic-state';
import { testCampaign } from '../campaign-matrix';
import { buildDeterministicArtifact, serializeDeterministicArtifact } from '../campaign-report';
import { runScenario, scenarioBySeed, SCENARIO_TIMEOUT_MS } from '../campaign-scenarios';

const campaign = testCampaign('lh-explorer-small');

it('lh-explorer-small: a full campaign is byte-identical across two runs of the same seed', () => {
  const a = campaign();
  // The matrix campaign carries an observer; with none this one also shows that observing changes nothing.
  const b = runScenario(scenarioBySeed('lh-explorer-small'));

  // The observer adds the purchase counts to the samples, so compare what the game itself produced.
  expect(b.termination).toEqual(a.termination);
  expect(firstSimulationDivergence(a.finalState, b.finalState)).toBeNull();
  const artifact = (run: typeof a) => serializeDeterministicArtifact(buildDeterministicArtifact({
    ...run,
    samples: run.samples.map(sample => ({
      ...sample, civs: sample.civs.map(({ rushGoldSpent: _spent, rushOptions: _options, ...civ }) => civ),
    })),
  }));
  expect(artifact(b)).toBe(artifact(a));
}, SCENARIO_TIMEOUT_MS * 2);
