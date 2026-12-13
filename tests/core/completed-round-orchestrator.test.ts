import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/core/game-state';
import { EventBus } from '@/core/event-bus';
import { runCompletedRound } from '@/core/completed-round-orchestrator';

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

  it.each(['improvements', 'majors', 'world', 'postprocess'] as const)(
    'restores the untouched input and discards events when %s throws',
    failingPhase => {
      const state = createNewGame(undefined, `round-failure-${failingPhase}`, 'small');
      const phases = {
        improvements: (current: typeof state, bus: EventBus) => {
          bus.emit('turn:start', { turn: current.turn, playerId: 'player' });
          if (failingPhase === 'improvements') throw new Error('failed');
          return { ...current, turn: 20 };
        },
        majors: (current: typeof state) => {
          if (failingPhase === 'majors') throw new Error('failed');
          return { ...current, turn: 30 };
        },
        world: (current: typeof state) => {
          if (failingPhase === 'world') throw new Error('failed');
          return { ...current, turn: 40 };
        },
        postprocess: (
          _before: Readonly<typeof state>,
          current: typeof state,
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

  it('#1830: clones GameState only once per completed round while keeping beforeRound immutable', () => {
    const state = createNewGame(undefined, 'round-single-clone', 'small');
    const originalClone = globalThis.structuredClone;
    let cloneCalls = 0;
    globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
      cloneCalls += 1;
      return originalClone(value, options);
    }) as typeof structuredClone;

    try {
      let seenBeforeTurn = -1;
      const result = runCompletedRound(state, new EventBus(), {
        improvements: current => {
          current.turn = 99;
          return current;
        },
        majors: current => current,
        world: current => current,
        postprocess: (before, current) => {
          seenBeforeTurn = before.turn;
          return current;
        },
      });
      expect(result.ok).toBe(true);
      expect(cloneCalls).toBe(1);
      expect(seenBeforeTurn).toBe(1);
      expect(state.turn).toBe(1);
    } finally {
      globalThis.structuredClone = originalClone;
    }
  });
});
