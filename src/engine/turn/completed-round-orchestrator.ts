import type { EventBus } from '@/kernel/event-bus';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import type { GameState } from '@/core/types';
import { withMapTileKeyCache } from '@/domain/world';
import { freezePublishedState } from '@/kernel/published-state-freeze';
import { assertStateInvariantsInDevelopment } from '@/engine/state-invariants/development-oracle';

export interface CompletedRoundPhases {
  improvements: (state: GameState, bus: EventBus) => GameState;
  majors: (state: GameState, bus: EventBus) => GameState;
  world: (state: GameState, bus: EventBus) => GameState;
  postprocess?: (
    beforeRound: Readonly<GameState>,
    state: GameState,
    bus: EventBus,
  ) => GameState;
}

export type CompletedRoundResult =
  | { ok: true; state: GameState; events: GameEventBuffer }
  | { ok: false; state: GameState; error: unknown };

export function runCompletedRound(
  state: GameState,
  _bus: EventBus,
  phases: CompletedRoundPhases,
): CompletedRoundResult {
  // #1976: no phase writes its input, so the round needs no copy: `state` is the first phase's input and also
  // the `beforeRound` snapshot. #1996: it is frozen in development and tests, so a write to it throws at that line.
  const beforeRound = freezePublishedState(state);
  const events = new GameEventBuffer();
  // #1934: every full-map walk in the round reuses one key list per tile record (`map-tile-keys.queries.ts`).
  return withMapTileKeyCache(() => runPhases(beforeRound, events, phases));
}

function runPhases(
  beforeRound: GameState,
  events: GameEventBuffer,
  phases: CompletedRoundPhases,
): CompletedRoundResult {
  try {
    let working = phases.improvements(beforeRound, events);
    working = phases.majors(working, events);
    working = phases.world(working, events);
    if (phases.postprocess) {
      working = phases.postprocess(beforeRound, working, events);
    }
    // #2455 (M1.1): advance commandSequence once per completed round if not already advanced.
    if (
      typeof working.commandSequence === 'number'
      && typeof beforeRound.commandSequence === 'number'
      && working.commandSequence === beforeRound.commandSequence
    ) {
      working = { ...working, commandSequence: working.commandSequence + 1 };
    }
    // #1995: in development, tests and e2e an inconsistent result fails the round here, naming what broke.
    assertStateInvariantsInDevelopment(working, `completed round, turn ${working.turn}`, { seatAssignedByCaller: true });
    return { ok: true, state: working, events };
  } catch (error) {
    events.discard();
    return { ok: false, state: beforeRound, error };
  }
}
