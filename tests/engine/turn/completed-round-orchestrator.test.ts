import { workingStateOf } from '@/core/working-state';
import type { GameState } from '@/core/types';
import { describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { GameStateInvariantError } from '@/engine/state-invariants';
import { eliminateCivilization } from '@/systems/civilization-elimination-system';
import { withoutOwnedAssets } from '../../systems/helpers/civilization-liveness-fixture';
import { makeVassalageFixture } from '../../systems/helpers/vassalage-fixture';
import { isWholeState } from '../../helpers/whole-state';

describe('runCompletedRound', () => {
  it('threads immutable completed-round phases in canonical order', () => {
    const state = createNewGame(undefined, 'round-order', 'small');
    const trace: string[] = [];
    const result = runCompletedRound(state, new EventBus(), {
      improvements: (current, bus) => {
        trace.push('improvements');
        bus.emit('turn:start', { turn: current.turn, playerId: 'player' });
        return { ...current, gameTitle: 'improved' };
      },
      majors: current => {
        trace.push('ai');
        return { ...current, gameTitle: `${current.gameTitle}-ai` };
      },
      world: current => {
        trace.push('world');
        return { ...current, turn: current.turn + 1 };
      },
      postprocess: (before, current) => {
        trace.push(`post:${before.turn}`);
        return current;
      },
    });

    expect(trace).toEqual(['improvements', 'ai', 'world', 'post:1']);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.turn).toBe(2);
      expect(result.state.gameTitle).toBe('improved-ai');
    }
    expect(state.turn).toBe(1);
    expect(state.gameTitle).not.toBe('improved-ai');
  });

  it('freezes the input, so a postprocess that writes beforeRound fails the round (#1996)', () => {
    const state = createNewGame(undefined, 'round-frozen-input', 'small');
    const result = runCompletedRound(state, new EventBus(), {
      improvements: current => current,
      majors: current => current,
      world: current => current,
      postprocess: (before, current) => {
        (before as { turn: number }).turn = 99;
        return current;
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(TypeError);
    expect(state.turn).toBe(1);
    expect(Object.isFrozen(state.civilizations)).toBe(true);
  });

  it('fails a round that leaves a roster desync, naming the invariant, in development and tests (#1995)', () => {
    const state = createNewGame(undefined, 'round-roster-desync', 'small');
    const result = runCompletedRound(state, new EventBus(), {
      improvements: current => current,
      majors: current => current,
      // A writer that adds a unit to `units` but not to its owner's roster: the bug class the oracle exists for.
      world: current => {
        const template = Object.values(current.units).find(unit => unit.owner === current.currentPlayer)!;
        const planted = { ...template, id: 'planted-unit' };
        return { ...current, units: { ...current.units, [planted.id]: planted } };
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(GameStateInvariantError);
      expect(String((result.error as Error).message)).toMatch(/unit-rosters invariant violated:[\s\S]*planted-unit/);
    }
    expect(result.state).toBe(state);
  });

  it('leaves the seat to the caller when the round conquers the last seat to move (#1995)', () => {
    // Hot seat: the round starts from the last human to end the turn, and the flow moves the seat afterwards.
    const state = makeVassalageFixture();
    expect(state.currentPlayer).toBe('vassal');
    const conquerSeat = (current: GameState) => {
      const eliminated = eliminateCivilization(withoutOwnedAssets(current, 'vassal'), 'vassal', 'overlord');
      expect(eliminated.eliminated).toBe(true);
      return eliminated.state;
    };

    const result = runCompletedRound(state, new EventBus(), {
      improvements: current => current,
      majors: current => current,
      world: conquerSeat,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.gameOver).toBeFalsy();
      expect(result.state.currentPlayer).toBe('vassal');
    }

    // Only the seat is exempt: a conquered civilization's leftover unit still fails the round.
    const leftover = runCompletedRound(state, new EventBus(), {
      improvements: current => current,
      majors: current => current,
      world: current => {
        const conquered = workingStateOf(conquerSeat(current));
        const template = Object.values(conquered.units).find(unit => unit.owner === 'overlord')!;
        const orphan = { ...template, id: 'orphan-unit', owner: 'vassal' };
        return { ...conquered, units: { ...conquered.units, [orphan.id]: orphan } };
      },
    });
    expect(leftover.ok).toBe(false);
    if (!leftover.ok) expect(String((leftover.error as Error).message)).toContain('orphan-unit');
  });

  it('passes a consistent round through the development oracle untouched (#1995)', () => {
    const state = createNewGame(undefined, 'round-consistent', 'small');
    const result = runCompletedRound(state, new EventBus(), {
      improvements: current => current,
      majors: current => current,
      world: current => ({ ...current, turn: current.turn + 1 }),
    });

    expect(result.ok).toBe(true);
  });

  it.each(['improvements', 'majors', 'world', 'postprocess'] as const)(
    'restores the untouched input and discards events when %s throws',
    failingPhase => {
      const state = createNewGame(undefined, `round-failure-${failingPhase}`, 'small');
      const phases = {
        improvements: (current: GameState, bus: EventBus) => {
          bus.emit('turn:start', { turn: current.turn, playerId: 'player' });
          if (failingPhase === 'improvements') throw new Error('failed');
          return { ...current, turn: 20 };
        },
        majors: (current: GameState) => {
          if (failingPhase === 'majors') throw new Error('failed');
          return { ...current, turn: 30 };
        },
        world: (current: GameState) => {
          if (failingPhase === 'world') throw new Error('failed');
          return { ...current, turn: 40 };
        },
        postprocess: (
          _before: Readonly<GameState>,
          current: GameState,
          bus: EventBus,
        ) => {
          bus.emit('ai:strategic-warning-audio', {
            viewerId: current.currentPlayer,
            turn: current.turn,
          });
          if (failingPhase === 'postprocess') throw new Error('failed');
          return current;
        },
      };

      const result = runCompletedRound(state, new EventBus(), phases);

      expect(result.ok).toBe(false);
      expect(result.state).toBe(state);
      expect(result.state.turn).toBe(1);
    },
  );

  it('#1830, #1976: hands the phases the input itself and never copies a GameState', () => {
    const state = createNewGame(undefined, 'round-no-clone', 'small');
    const clone = vi.spyOn(globalThis, 'structuredClone');
    try {
      let firstPhaseInput: GameState | null = null;
      let seenBefore: Readonly<GameState> | null = null;
      const result = runCompletedRound(state, new EventBus(), {
        improvements: current => {
          firstPhaseInput = current;
          return { ...current, turn: 99 };
        },
        majors: current => current,
        world: current => current,
        postprocess: (before, current) => {
          seenBefore = before;
          return current;
        },
      });
      expect(result.ok).toBe(true);
      expect(clone.mock.calls.filter(([value]) => isWholeState(value))).toHaveLength(0);
      expect(firstPhaseInput).toBe(state);
      expect(seenBefore).toBe(state);
      expect(state.turn).toBe(1);
    } finally {
      clone.mockRestore();
    }
  });

  it('#1976: a phase that writes its input fails the round and leaves the input as it was', () => {
    const state = createNewGame(undefined, 'round-frozen-phase-input', 'small');
    const result = runCompletedRound(state, new EventBus(), {
      improvements: current => {
        (current as { turn: number }).turn = 99;
        return current;
      },
      majors: current => current,
      world: current => current,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(TypeError);
    expect(state.turn).toBe(1);
  });

  it('#2455: advances commandSequence by 1 on a successful completed round and leaves it unchanged on failure', () => {
    const state = createNewGame(undefined, 'round-command-seq', 'small');
    expect(state.commandSequence).toBe(0);

    const ok = runCompletedRound(state, new EventBus(), {
      improvements: current => current,
      majors: current => current,
      world: current => ({ ...current, turn: current.turn + 1 }),
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.state.commandSequence).toBe(1);

    const failed = runCompletedRound(state, new EventBus(), {
      improvements: current => current,
      majors: () => { throw new Error('boom'); },
      world: current => current,
    });
    expect(failed.ok).toBe(false);
    expect(failed.state.commandSequence).toBe(0);
  });

  it('#2460: GameEventBuffer collects enqueued command events and discards every buffered event when a round fails', () => {
    const state = createNewGame(undefined, 'round-buffer-discard', 'small');
    const targetBus = new EventBus();
    const observed: string[] = [];
    targetBus.on('turn:start', () => observed.push('turn:start'));
    targetBus.on('turn:end', () => observed.push('turn:end'));

    let capturedBuffer: GameEventBuffer | undefined;
    const failed = runCompletedRound(state, targetBus, {
      improvements: (current, bus) => {
        bus.emit('turn:start', { turn: current.turn, playerId: 'player' });
        if (bus instanceof GameEventBuffer) {
          bus.enqueue([{ type: 'turn:end', data: { turn: current.turn, playerId: 'player' } }]);
          capturedBuffer = bus;
        }
        return current;
      },
      majors: () => { throw new Error('phase failure'); },
      world: current => current,
    });

    expect(failed.ok).toBe(false);
    expect(capturedBuffer?.isDiscarded).toBe(true);
    expect(capturedBuffer?.size).toBe(0);
    expect(capturedBuffer?.drain()).toEqual([]);
    capturedBuffer?.commitTo(targetBus);
    expect(observed).toEqual([]);
  });
});
