import type { GameEvents } from './types';

type Listener<T> = (data: T) => void;

export class EventBus {
  private listeners = new Map<string, Set<Listener<any>>>();

  on<K extends keyof GameEvents>(
    event: K,
    listener: Listener<GameEvents[K]>,
  ): () => void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(listener);
    return () => {
      this.listeners.get(event)?.delete(listener);
    };
  }

  once<K extends keyof GameEvents>(
    event: K,
    listener: Listener<GameEvents[K]>,
  ): () => void {
    const wrapped: Listener<GameEvents[K]> = (data) => {
      unsub();
      listener(data);
    };
    const unsub = this.on(event, wrapped);
    return unsub;
  }

  /**
   * Calls every listener even when one throws (#1999), then rethrows: the one error as it was, or an
   * `AggregateError` of all of them. The emitter sees failures exactly as before; only the later listeners
   * no longer depend on the earlier ones succeeding.
   */
  emit<K extends keyof GameEvents>(event: K, data: GameEvents[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    const errors: unknown[] = [];
    for (const listener of set) {
      try {
        listener(data);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} listeners of '${String(event)}' failed`);
  }
}
