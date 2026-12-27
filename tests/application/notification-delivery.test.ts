import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect, vi } from 'vitest';
import { createNotificationDelivery } from '@/application/notification-delivery';
import { deepFreeze } from '@/systems/published-state-freeze';
import type { GameState } from '@/core/types';
import { makeState, make } from '../adapters/ui/helpers/notification-state';

describe('notification delivery contract', () => {
  it('never writes the published state: it hands a new one to recordBookkeeping (#1996)', () => {
    for (const hotSeat of [undefined, { players: [] }]) {
      let current = deepFreeze(makeState(hotSeat ? { hotSeat: hotSeat as any } : {}));
      const published = current;
      const recordBookkeeping = vi.fn((next: GameState) => { current = workingStateOf(deepFreeze(next)); });
      const delivery = createNotificationDelivery({
        getState: () => current, recordBookkeeping, toast: vi.fn(), isSuppressed: () => false,
      });

      delivery.deliver('p2', 'Queued for the other seat', 'warning');
      delivery.log('p1', 'Routine result', 'info');

      expect(recordBookkeeping).toHaveBeenCalledTimes(2);
      expect(published.notificationLog).toEqual({});
      expect(current.notificationLog!.p2).toHaveLength(1);
      expect(current.notificationLog!.p1).toHaveLength(1);
      expect(current.pendingEvents!.p2 ?? []).toHaveLength(hotSeat ? 1 : 0);
      expect(current.idCounters.nextNotificationId).toBe(3);
    }
  });

  it('toasts and logs for the active unsuppressed viewer', () => {
    const state = makeState();
    const { delivery, toast } = make(state);
    delivery.deliver('p1', 'War!', 'warning');
    expect(toast).toHaveBeenCalledWith('War!', 'warning', undefined, undefined);
    expect(state.notificationLog!['p1']).toHaveLength(1);
    expect(fixtureValue(fixtureValue(state.notificationLog!['p1'])[0]).turn).toBe(6);
  });

  it('hot seat: queues (no toast) for a non-current human — the leak regression', () => {
    const state = makeState({ hotSeat: { players: [] } as any });
    const { delivery, toast } = make(state); // currentPlayer is p1
    delivery.deliver('p2', 'Secret consequence', 'warning');
    expect(toast).not.toHaveBeenCalled();
    expect(state.notificationLog!['p2']).toHaveLength(1);
    expect(state.pendingEvents!['p2']).toHaveLength(1);
    expect(fixtureValue(fixtureValue(state.pendingEvents!['p2'])[0]).message).toBe('Secret consequence');
  });

  it('hot seat: queues for the current player while presentation is suppressed', () => {
    const state = makeState({ hotSeat: { players: [] } as any });
    const { delivery, toast } = make(state, true);
    delivery.deliver('p1', 'Mid-handoff event', 'info');
    expect(toast).not.toHaveBeenCalled();
    expect(state.pendingEvents!['p1']).toHaveLength(1);
  });

  it('solo: toasts even for consequence events (single human is always the viewer)', () => {
    const state = makeState(); // no hotSeat
    const { delivery, toast } = make(state);
    delivery.deliver('p1', 'You met the Aztecs.', 'info');
    expect(toast).toHaveBeenCalledTimes(1);
    expect(state.pendingEvents!['p1'] ?? []).toHaveLength(0); // never queue in solo
  });

  it('passes sfxCue through to the toast callback for the active unsuppressed viewer', () => {
    const state = makeState();
    const { delivery, toast } = make(state);
    delivery.deliver('p1', 'A religion event', 'success', undefined, undefined, 'religion-founded');
    expect(toast).toHaveBeenCalledWith('A religion event', 'success', undefined, 'religion-founded');
  });

  it('AI recipients get log-only', () => {
    const state = makeState();
    const { delivery, toast } = make(state);
    delivery.deliver('ai1', 'AI thing', 'info');
    expect(toast).not.toHaveBeenCalled();
    expect(state.pendingEvents!['ai1'] ?? []).toHaveLength(0);
    expect(state.notificationLog!['ai1']).toHaveLength(1);
  });

  it('log-only: appends for the active viewer without a toast (#419 notification fatigue)', () => {
    const state = makeState();
    const { delivery, toast } = make(state);
    delivery.log('p1', 'Your spy gathered intelligence on Carthage.', 'success');
    expect(toast).not.toHaveBeenCalled();
    expect(state.notificationLog!['p1']).toHaveLength(1);
    expect(fixtureValue(fixtureValue(state.notificationLog!['p1'])[0]).message).toBe('Your spy gathered intelligence on Carthage.');
  });

  it('log-only: never queues a hot-seat handoff event for a non-current human', () => {
    const state = makeState({ hotSeat: { players: [] } as any });
    const { delivery, toast } = make(state); // currentPlayer is p1
    delivery.log('p2', 'Routine intel gathered.', 'success');
    expect(toast).not.toHaveBeenCalled();
    expect(state.pendingEvents!['p2'] ?? []).toHaveLength(0);
    expect(state.notificationLog!['p2']).toHaveLength(1);
  });

  it('log-only: appends for AI recipients and keeps optional fields', () => {
    const state = makeState();
    const target = { kind: 'map' as const, coord: { q: 1, r: 2 }, label: 'Utica' };
    const { delivery, toast } = make(state);
    delivery.log('ai1', 'Routine intel gathered.', 'success', target);
    expect(toast).not.toHaveBeenCalled();
    expect(state.notificationLog!['ai1']).toHaveLength(1);
    expect(fixtureValue(fixtureValue(state.notificationLog!['ai1'])[0]).target).toEqual(target);
  });

  it('log-only: withHappenedTurn stamps the round the event belonged to', () => {
    const state = makeState();
    const { delivery } = make(state);
    delivery.withHappenedTurn(5, () => {
      delivery.log('p1', 'Happened last round', 'info');
    });
    expect(fixtureValue(fixtureValue(state.notificationLog!['p1'])[0]).turn).toBe(5);
  });

  it('withHappenedTurn stamps the round the event belonged to', () => {
    const state = makeState(); // state.turn === 6
    const { delivery } = make(state);
    delivery.withHappenedTurn(5, () => {
      delivery.deliver('p1', 'Happened last round', 'info');
    });
    expect(fixtureValue(fixtureValue(state.notificationLog!['p1'])[0]).turn).toBe(5);
    delivery.deliver('p1', 'Happens now', 'info');
    expect(fixtureValue(fixtureValue(state.notificationLog!['p1'])[1]).turn).toBe(6); // context reset
  });

  it('withHappenedTurn resets context even when fn throws', () => {
    const state = makeState();
    const { delivery } = make(state);
    expect(() => delivery.withHappenedTurn(5, () => { throw new Error('boom'); })).toThrow('boom');
    delivery.deliver('p1', 'after throw', 'info');
    expect(fixtureValue(fixtureValue(state.notificationLog!['p1'])[0]).turn).toBe(6);
  });

  it('nested withHappenedTurn restores the outer turn instead of clearing to live turn', () => {
    const state = makeState(); // state.turn === 6
    const { delivery } = make(state);
    delivery.withHappenedTurn(4, () => {
      delivery.withHappenedTurn(3, () => {
        delivery.log('p1', 'inner turn', 'info');
      });
      delivery.log('p1', 'outer turn after inner', 'info');
    });
    delivery.log('p1', 'live turn after outer', 'info');
    const log = fixtureValue(state.notificationLog!['p1']);
    expect(fixtureValue(log[0]).turn).toBe(3);
    expect(fixtureValue(log[1]).turn).toBe(4);
    expect(fixtureValue(log[2]).turn).toBe(6);
  });
});
