import type { GameState } from '@/core/types';
import {
  formatGameStateViolations,
  collectGameStateViolations,
  GameStateInvariantError,
  SAVE_STATE_INVARIANTS,
} from '@/systems/state-invariants';

/**
 * #1006 — the cross-system structural invariants the save-compatibility matrix asserts after every
 * `migrate → process a turn → save → reload`. The checks live in `src/systems/state-invariants/` so the game can run
 * them too (#1995); this module is the test-facing name for them.
 */
export * from '@/systems/state-invariants/entity-invariants';
export * from '@/systems/state-invariants/relationship-invariants';
export { SAVE_STATE_INVARIANTS };

/** Run every structural invariant and throw once, listing every failure, so one bad save reports all its problems. */
export function assertSaveStateInvariants(state: GameState, context?: string): void {
  const message = formatGameStateViolations(collectGameStateViolations(state, SAVE_STATE_INVARIANTS), context);
  if (message) throw new GameStateInvariantError(message.replace('game-state invariants violated', 'save-state invariants violated'));
}
