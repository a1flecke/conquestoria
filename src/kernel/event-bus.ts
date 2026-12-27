/**
 * The events the bus can carry, by name. The kernel names none (#2056): `src/core/types.ts` registers the game's
 * `GameEvents` here by declaration merging, so `on` and `emit` stay fully typed while this file imports nothing.
 */
export interface EventMap {}

type Listener<T> = (data: T) => void;

/** An event a command wants announced. The command returns it; its caller publishes it (#2358). */
export type PendingEvent = {
  [K in keyof EventMap]: Readonly<{ type: K; data: EventMap[K] }>;
}[keyof EventMap];

/** A command's new state and the events to publish for it. */
export type CommandOutcome<State> = Readonly<{ state: State; events: readonly PendingEvent[] }>;

export class EventBus {
  private listeners = new Map<string, Set<Listener<any>>>();

  on<K extends keyof EventMap>(
    event: K,
    listener: Listener<EventMap[K]>,
  ): () => void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(listener);
    return () => {
      this.listeners.get(event)?.delete(listener);
    };
  }

  once<K extends keyof EventMap>(
    event: K,
    listener: Listener<EventMap[K]>,
  ): () => void {
    const wrapped: Listener<EventMap[K]> = (data) => {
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
  emit<K extends keyof EventMap>(event: K, data: EventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    const errors: unknown[] = [];
    for (const listener of [...set]) {
      if (!set.has(listener)) continue;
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

/** Publishes a command's events in the order it listed them. A caller with no bus announces nothing. */
export function publish(bus: EventBus | undefined, events: readonly PendingEvent[]): void {
  for (const event of events) bus?.emit(event.type, event.data);
}

/** Publishes a command's events and hands back its state, for a caller that still announces as it goes. */
export function published<State>(bus: EventBus | undefined, outcome: CommandOutcome<State>): State {
  publish(bus, outcome.events);
  return outcome.state;
}

/** `published` for a command whose result carries more than the state: publishes, then hands the result back. */
export function announced<Outcome extends Readonly<{ events: readonly PendingEvent[] }>>(bus: EventBus | undefined, outcome: Outcome): Outcome {
  publish(bus, outcome.events);
  return outcome;
}
