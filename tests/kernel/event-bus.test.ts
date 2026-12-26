import { EventBus } from '@/kernel/event-bus';

describe('EventBus', () => {
  let bus: EventBus;

  beforeEach(() => {
    bus = new EventBus();
  });

  it('calls listener when event is emitted', () => {
    const listener = vi.fn();
    bus.on('turn:start', listener);
    bus.emit('turn:start', { turn: 1, playerId: 'p1' });
    expect(listener).toHaveBeenCalledWith({ turn: 1, playerId: 'p1' });
  });

  it('accepts only the events the game registers, each with its own payload (#2056)', () => {
    // @ts-expect-error -- no such event is registered
    bus.emit('no-such-event', {});
    // @ts-expect-error -- turn:start carries a turn number
    bus.emit('turn:start', { turn: 'one', playerId: 'p1' });
    bus.on('turn:start', payload => {
      const turn: number = payload.turn;
      expect(turn).toBe(1);
    });
    bus.emit('turn:start', { turn: 1, playerId: 'p1' });
    expect.assertions(1);
  });

  it('supports multiple listeners for same event', () => {
    const a = vi.fn();
    const b = vi.fn();
    bus.on('turn:end', a);
    bus.on('turn:end', b);
    bus.emit('turn:end', { turn: 1, playerId: 'p1' });
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
  });

  it('unsubscribes via returned function', () => {
    const listener = vi.fn();
    const unsub = bus.on('turn:start', listener);
    unsub();
    bus.emit('turn:start', { turn: 2, playerId: 'p1' });
    expect(listener).not.toHaveBeenCalled();
  });

  it('does not throw when emitting event with no listeners', () => {
    expect(bus.emit('turn:start', { turn: 1, playerId: 'p1' })).toBeUndefined();
  });

  // #1999: one throwing presentation listener must not skip the listeners after it.
  it('runs every listener when an earlier one throws, then rethrows that error', () => {
    const failure = new Error('presentation listener failed');
    const recorded: number[] = [];
    bus.on('turn:start', () => {
      throw failure;
    });
    bus.on('turn:start', data => recorded.push(data.turn));

    expect(() => bus.emit('turn:start', { turn: 3, playerId: 'p1' })).toThrow(failure);
    expect(recorded).toEqual([3]);
  });

  it('reports every failing listener of one emit together, after all listeners ran', () => {
    const first = new Error('first');
    const second = new Error('second');
    const after = vi.fn();
    bus.on('turn:end', () => {
      throw first;
    });
    bus.on('turn:end', () => {
      throw second;
    });
    bus.on('turn:end', after);

    let thrown: unknown;
    try {
      bus.emit('turn:end', { turn: 1, playerId: 'p1' });
    } catch (error) {
      thrown = error;
    }

    expect(after).toHaveBeenCalledOnce();
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([first, second]);
  });

  it('once listener fires only once', () => {
    const listener = vi.fn();
    bus.once('tech:completed', listener);
    bus.emit('tech:completed', { civId: 'c1', techId: 't1' });
    bus.emit('tech:completed', { civId: 'c1', techId: 't2' });
    expect(listener).toHaveBeenCalledOnce();
  });

  it('does not invoke listeners added mid-emit and skips listeners unsubscribed mid-emit', () => {
    const lateListener = vi.fn();
    const removedListener = vi.fn();
    let unsubscribeRemoved: () => void = () => {};

    bus.on('turn:start', () => {
      bus.on('turn:start', lateListener);
      unsubscribeRemoved();
    });
    unsubscribeRemoved = bus.on('turn:start', removedListener);

    bus.emit('turn:start', { turn: 4, playerId: 'p1' });

    expect(lateListener).not.toHaveBeenCalled();
    expect(removedListener).not.toHaveBeenCalled();

    bus.emit('turn:start', { turn: 5, playerId: 'p1' });
    expect(lateListener).toHaveBeenCalledOnce();
  });
});
