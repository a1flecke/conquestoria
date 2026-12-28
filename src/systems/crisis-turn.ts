import type { EventBus } from '@/kernel/event-bus';
import { tickCrisisByArchetype } from './crisis-progression';
import { runStagedLifecycleTurn } from './staged-lifecycle-engine';

type CrisisTurnState = Parameters<typeof tickCrisisByArchetype>[0];

export function processCrisisTurn(state: CrisisTurnState, bus: EventBus): CrisisTurnState {
  return runStagedLifecycleTurn(
    state,
    bus,
    { get: s => s.activeCrises, set: (s, activeCrises) => ({ ...s, activeCrises }) },
    (s, crisis, b) => {
      const { crisis: record, state: nextState } = tickCrisisByArchetype(s, crisis, b);
      return { record, state: nextState };
    },
  );
}
