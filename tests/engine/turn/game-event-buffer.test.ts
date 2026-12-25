import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import type { GameEvents, GameState } from '@/core/types';

/**
 * The events whose payload has a top-level field that can hold a whole `GameState`. The buffer clones every payload it
 * holds, so one such field costs a whole-state clone per event: minor-civ events carried one until #1934 and it was the
 * largest clone cost in a long campaign. A listener reads the state the session holds when the event is delivered.
 */
type StateCarryingEvents<Events> = {
  [K in keyof Events]: Extract<Events[K][keyof Events[K]], GameState> extends never ? never : K;
}[keyof Events];

describe('GameEventBuffer', () => {
  it('retains events until one idempotent commit', () => {
    const target = new EventBus();
    const listener = vi.fn();
    target.on('turn:start', listener);
    const buffer = new GameEventBuffer();
    buffer.emit('turn:start', { turn: 4, playerId: 'player' });

    expect(listener).not.toHaveBeenCalled();
    expect(buffer.commitTo(target)).toEqual([]);
    expect(listener).toHaveBeenCalledOnce();
    expect(buffer.commitTo(target)).toEqual([]);
    expect(listener).toHaveBeenCalledOnce();
  });

  it('discard prevents forwarding and commit continues after one event dispatch fails', () => {
    const target = new EventBus();
    const later = vi.fn();
    target.on('turn:start', () => {
      throw new Error('broken presentation');
    });
    target.on('turn:end', later);
    const buffer = new GameEventBuffer();
    buffer.emit('turn:start', { turn: 4, playerId: 'player' });
    buffer.emit('turn:end', { turn: 4, playerId: 'player' });

    expect(buffer.commitTo(target)).toHaveLength(1);
    expect(later).toHaveBeenCalledOnce();

    const discarded = new GameEventBuffer();
    discarded.emit('turn:end', { turn: 5, playerId: 'player' });
    discarded.discard();
    expect(discarded.commitTo(target)).toEqual([]);
    expect(later).toHaveBeenCalledOnce();
  });

  it('holds no event whose payload carries a whole game state (#1934)', () => {
    const noneCarryState: [StateCarryingEvents<GameEvents>] extends [never] ? true : false = true;
    const detected: StateCarryingEvents<{ fine: { turn: number }; heavy: { minorCivId: string; state?: GameState } }> = 'heavy';
    // @ts-expect-error -- an event without a state field is not reported
    const notDetected: StateCarryingEvents<{ fine: { turn: number } }> = 'fine';
    expect([noneCarryState, detected, notDetected]).toEqual([true, 'heavy', 'fine']);
  });
});
