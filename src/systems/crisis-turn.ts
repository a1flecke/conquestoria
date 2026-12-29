import type { CommandOutcome } from '@/kernel/event-bus';
import { tickCrisisByArchetype } from './crisis-progression';
import { runStagedLifecycleTurnOutcome } from './staged-lifecycle-engine';

type CrisisTurnState = Parameters<typeof tickCrisisByArchetype>[0];

export function processCrisisTurn(state: CrisisTurnState): CommandOutcome<CrisisTurnState> {
  return runStagedLifecycleTurnOutcome(
    state,
    { get: s => s.activeCrises, set: (s, activeCrises) => ({ ...s, activeCrises }) },
    (s, crisis) => {
      const { crisis: record, state: nextState, events } = tickCrisisByArchetype(s, crisis);
      return { record, state: nextState, events };
    },
  );
}
