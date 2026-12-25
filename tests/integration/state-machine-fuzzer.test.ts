import type { GameState } from '@/core/types';
import { describe, it, expect } from 'vitest';
import { createNewGame, createHotSeatGame } from '@/engine/setup/game-state';
import {
  runFuzzSession,
  shrinkActionSequence,
  type FuzzAction,
} from '../helpers/state-machine-fuzzer';
import { assertGameStateInvariants } from '../helpers/game-state-invariants';

describe('deterministic seeded state-machine fuzzer (#1957)', () => {
  const FAST_SOLO_SEEDS = [
    'fuzz-1957-s01',
    'fuzz-1957-s02',
    'fuzz-1957-s03',
    'fuzz-1957-s04',
    'fuzz-1957-s05',
    'fuzz-1957-s06',
    'fuzz-1957-s07',
    'fuzz-1957-s08',
    'fuzz-1957-s09',
    'fuzz-1957-s10',
    'fuzz-1957-s11',
    'fuzz-1957-s12',
  ];

  it.each(FAST_SOLO_SEEDS)('solo seed %s preserves all GameState invariants across randomized actions', (seed) => {
    const initial = createNewGame(undefined, seed, 'small');
    const result = runFuzzSession(initial, seed, { steps: 18 });
    expect(result.actionsExecuted.length).toBe(18);
    assertGameStateInvariants(result.finalState, {
      context: `${seed} final`,
      verifySaveLoadRoundTrip: true,
    });
  }, 20_000);

  it('hot-seat 2-human campaign preserves all GameState invariants across randomized actions', () => {
    const initial = createHotSeatGame(
      {
        playerCount: 2,
        players: [
          { slotId: 'player-1', name: 'Alice', civType: 'rome', isHuman: true },
          { slotId: 'player-2', name: 'Bob', civType: 'egypt', isHuman: true },
        ],
        mapSize: 'small',
      },
      'fuzz-1957-hotseat-1',
    );
    const result = runFuzzSession(initial, 'fuzz-1957-hotseat-1', { steps: 18 });
    expect(result.actionsExecuted.length).toBe(18);
    assertGameStateInvariants(result.finalState, {
      context: 'hotseat final',
      verifySaveLoadRoundTrip: true,
    });
  }, 20_000);

  it('shrinkActionSequence minimizes a failing trace to the exact offending action', () => {
    const initial = createNewGame(undefined, 'fuzz-shrink-test', 'small');
    const actions: FuzzAction[] = [
      { kind: 'save_load_roundtrip' },
      { kind: 'end_turn' },
      { kind: 'save_load_roundtrip' },
      { kind: 'end_turn' },
      { kind: 'save_load_roundtrip' },
    ];
    // Synthetic oracle that fails as soon as turn >= 2
    const syntheticOracle = (state: GameState) => {
      if (state.turn >= 2) {
        throw new Error('synthetic turn >= 2 failure');
      }
    };
    const shrunk = shrinkActionSequence(initial, actions, syntheticOracle);
    expect(shrunk.minimalActions).toEqual([{ kind: 'end_turn' }]);
    expect(shrunk.error.message).toContain('synthetic turn >= 2 failure');
  });
});
