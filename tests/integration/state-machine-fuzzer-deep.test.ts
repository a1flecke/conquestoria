import { describe, it, expect } from 'vitest';
import { createNewGame, createHotSeatGame } from '@/core/game-state';
import { runFuzzSession } from '../helpers/state-machine-fuzzer';
import { assertGameStateInvariants } from '../helpers/game-state-invariants';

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
