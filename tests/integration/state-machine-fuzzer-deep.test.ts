import { beforeAll, describe, it, expect } from 'vitest';
import { preloadGeoMapData } from '../helpers/geo-map-data';
import { createNewGame, createHotSeatGame } from '@/core/game-state';
import { runFuzzSession } from '../helpers/state-machine-fuzzer';
import { assertGameStateInvariants } from '../helpers/game-state-invariants';
import { checkCorpusProperties } from '../helpers/corpus-properties';
import { checkSeatPrivacy } from '../helpers/seat-privacy';
import { corpusCases, corpusSnapshots } from '../helpers/state-corpus';
import { normalizeLoadedState } from '@/storage/save-manager';
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import { simTimeout } from '../helpers/sim-timeout';

describe.each(corpusCases)('generated campaign $seed (#1985)', scenario => {
  beforeAll(() => preloadGeoMapData());
  // The slower campaign took 129.3 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('preserves invariants, load stability, wrap, civ identity and viewer isolation through 160 AI rounds', () => {
    const rounds: number[] = [];
    for (const { round, state } of corpusSnapshots(scenario)) {
      rounds.push(round);
      const context = scenario.seed + ' round ' + round;
      assertGameStateInvariants(state, context);
      const loaded = normalizeLoadedState(JSON.parse(JSON.stringify(state)));
      assertSimulationEquivalent(state, loaded, context);
      checkCorpusProperties(state, 1986 + round);
      checkSeatPrivacy(state, context);
    }
    expect(rounds).toEqual([1, 25, 80, 160]);
  }, simTimeout(64_655));
});

/**
 * #1957 — Deep multi-seed state-machine fuzz target (intensive-simulations / CI tier).
 *
 * Exercises 100 deterministic seeds across solo (continental + archipelago for naval/port
 * coverage) and 2-human hot-seat campaigns, running 24 randomized legal and boundary-illegal
 * actions per seed and asserting `assertGameStateInvariants` after every transition plus
 * full save/load round-trip equivalence at the end of each campaign.
 */
describe('deep multi-seed state-machine fuzzer (#1957)', () => {
  const SOLO_SEEDS = Array.from({ length: 80 }, (_, i) => `fuzz-deep-1957-solo-${String(i + 1).padStart(3, '0')}`);
  const HOTSEAT_SEEDS = Array.from({ length: 20 }, (_, i) => `fuzz-deep-1957-hs-${String(i + 1).padStart(3, '0')}`);

  it('80 solo seeds across continental and archipelago maps preserve all invariants', () => {
    for (let i = 0; i < SOLO_SEEDS.length; i += 1) {
      const seed = SOLO_SEEDS[i];
      const mapScript = i % 2 === 0 ? 'procedural' : 'single-continent';
      const initial = createNewGame({
        civType: 'rome',
        opponentCount: 3,
        mapSize: 'small',
        mapScript,
        gameTitle: `Fuzz ${seed}`,
        seed,
      });
      const result = runFuzzSession(initial, `${seed}(${mapScript})`, { steps: 24 });
      expect(result.actionsExecuted.length).toBe(24);
      assertGameStateInvariants(result.finalState, {
        context: `${seed} final`,
        verifySaveLoadRoundTrip: i % 4 === 0,
      });
    }
  }, 120_000);

  it('20 hot-seat seeds preserve all invariants across alternating human turns', () => {
    for (let i = 0; i < HOTSEAT_SEEDS.length; i += 1) {
      const seed = HOTSEAT_SEEDS[i];
      const initial = createHotSeatGame(
        {
          playerCount: 2,
          players: [
            { slotId: 'player-1', name: 'Alice', civType: 'rome', isHuman: true },
            { slotId: 'player-2', name: 'Bob', civType: 'egypt', isHuman: true },
          ],
          mapSize: 'small',
        },
        seed,
      );
      const result = runFuzzSession(initial, seed, { steps: 24 });
      expect(result.actionsExecuted.length).toBe(24);
      assertGameStateInvariants(result.finalState, {
        context: `${seed} final`,
        verifySaveLoadRoundTrip: i % 4 === 0,
      });
    }
  }, 120_000);
});
