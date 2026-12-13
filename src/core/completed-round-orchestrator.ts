import type { EventBus } from '@/core/event-bus';
import { GameEventBuffer } from '@/core/game-event-buffer';
import type { GameState } from '@/core/types';
import { withMapTileKeyCache } from '@/systems/map-tile-keys';
import { freezePublishedState } from '@/systems/published-state-freeze';
import { assertStateInvariantsInDevelopment } from '@/systems/state-invariants/development-oracle';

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
  // `working` is a full deep clone of `state`, so `state` itself is never mutated by the
  // phases and serves directly as the immutable `beforeRound` snapshot (#1830).
  // #1996: frozen in development and tests, so a phase that writes the input (or `postprocess`
  // writing `beforeRound`) throws at the offending line.
  const beforeRound: Readonly<GameState> = freezePublishedState(state);
  const events = new GameEventBuffer();
  // #1934: every full-map walk in the round reuses one key list per tile record (`map-tile-keys.ts`).
  return withMapTileKeyCache(() => runPhases(state, beforeRound, events, phases));
}

function runPhases(
  state: GameState,
  beforeRound: Readonly<GameState>,
  events: GameEventBuffer,
  phases: CompletedRoundPhases,
): CompletedRoundResult {
  try {
    let working = structuredClone(state);
    working = phases.improvements(working, events);
    working = phases.majors(working, events);
    working = phases.world(working, events);
    if (phases.postprocess) {
      working = phases.postprocess(beforeRound, working, events);
    }
    // #1995: in development, tests and e2e an inconsistent result fails the round here, naming what broke.
    assertStateInvariantsInDevelopment(working, `completed round, turn ${working.turn}`, { seatAssignedByCaller: true });
    return { ok: true, state: working, events };
  } catch (error) {
    events.discard();
    return { ok: false, state, error };
  }
}
