import { EventBus, type PendingEvent } from '@/kernel/event-bus';
import type { GameEvents } from '@/core/types';

/**
 * Atomic event collection buffer at the round and command publication boundary (#2460).
 *
 * Collects plain serializable `PendingEvent` records during speculative execution.
 * On success, callers either `commitTo(bus)` to publish in exact order or `drain()`
 * to return the ordered plain events. On failure/rollback, `discard()` drops every
 * buffered event so no subscriber ever observes partial work.
 */
export class GameEventBuffer extends EventBus {
  private events: PendingEvent[] = [];
  private consumed = false;
  private discarded = false;

  get size(): number {
    return this.events.length;
  }

  get isDiscarded(): boolean {
    return this.discarded;
  }

  override emit<K extends keyof GameEvents>(event: K, data: GameEvents[K]): void {
    if (this.consumed) return;
    this.events.push({ type: event, data: structuredClone(data) } as PendingEvent);
  }

  enqueue(events: readonly PendingEvent[]): void {
    if (this.consumed) return;
    for (const event of events) {
      this.events.push({ type: event.type, data: structuredClone(event.data) } as PendingEvent);
    }
  }

  snapshot(): readonly PendingEvent[] {
    return this.events.map(event => ({ type: event.type, data: structuredClone(event.data) }) as PendingEvent);
  }

  drain(): readonly PendingEvent[] {
    if (this.consumed) return [];
    this.consumed = true;
    const drained = this.events;
    this.events = [];
    return drained;
  }

  commitTo(target: EventBus): readonly unknown[] {
    if (this.consumed) return [];
    this.consumed = true;
    const errors: unknown[] = [];
    for (const event of this.events) {
      try {
        target.emit(event.type, event.data);
      } catch (error) {
        errors.push(error);
      }
    }
    this.events = [];
    return errors;
  }

  discard(): void {
    if (this.consumed) return;
    this.consumed = true;
    this.discarded = true;
    this.events = [];
  }
}
