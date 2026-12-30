// #990: the ONE reusable staged-lifecycle turn loop, generalized from
// crisis-lifecycle.ts's pre-#990 `processCrisisTurn` (see #1012). Deliberately
// domain-free — no import of ActiveCrisis, ActiveEventChain, or any other
// concrete record shape — so this is genuinely one engine with multiple consumers
// (`crisis-turn`, `event-chain-lifecycle`, `grand-contest`), not copy-pasted twins.
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';

export interface StagedLifecycleAccessor<TState, TRecord> {
  get: (state: TState) => Record<string, TRecord> | undefined;
  set: (state: TState, records: Record<string, TRecord>) => TState;
}

export type StagedLifecycleOutcomeTick<TState, TRecord> = (
  state: TState,
  record: TRecord,
) => { record: TRecord | null; state: TState; events: readonly PendingEvent[] };

/**
 * Iterates every active record in stable (sorted-id) order, ticks each one,
 * and either replaces it or drops it based on the tick's result. Sorted
 * iteration is load-bearing for determinism: two records ticking in the same
 * turn must always evaluate in the same order regardless of `Object.keys`
 * insertion order (which is not itself a determinism guarantee across a
 * save/reload boundary).
 */

export function runStagedLifecycleTurnOutcome<TState, TRecord>(
  state: TState,
  accessor: StagedLifecycleAccessor<TState, TRecord>,
  tick: StagedLifecycleOutcomeTick<TState, TRecord>,
): CommandOutcome<TState> {
  let nextState = state;
  const events: PendingEvent[] = [];
  const ids = Object.keys(accessor.get(state) ?? {}).sort();
  for (const id of ids) {
    const record = accessor.get(nextState)?.[id];
    if (!record) continue;
    const { record: updated, state: tickedState, events: tickEvents } = tick(nextState, record);
    events.push(...tickEvents);
    const records: Record<string, TRecord> = { ...(accessor.get(tickedState) ?? {}) };
    if (updated) {
      records[id] = updated;
    } else {
      delete records[id];
    }
    nextState = accessor.set(tickedState, records);
  }
  return { state: nextState, events };
}
