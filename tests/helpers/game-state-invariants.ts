import type { GameState } from '@/core/types';
import { migrateSaveToCurrent } from '@/engine/persistence/save-migrations';
import {
  collectGameStateViolations,
  formatGameStateViolations,
  GameStateInvariantError,
} from '@/systems/state-invariants';
import { assertSimulationEquivalent } from './deterministic-state';

/**
 * #1957 — the unified `GameState` invariant oracle, as tests use it. The checks live in
 * `src/systems/state-invariants/` so the game runs them too (#1995): after every completed round in development, tests
 * and e2e, and at autosave in production. This module adds the throwing form and the optional save/load round trip.
 */
export * from '@/systems/state-invariants/content-invariants';
export { GAME_STATE_INVARIANTS, GameStateInvariantError } from '@/systems/state-invariants';

export interface AssertGameStateInvariantsOptions {
  /** Human-readable label included in failure messages (e.g. seed + step). */
  context?: string;
  /**
   * When true, serializes `state` through JSON + `migrateSaveToCurrent` and
   * asserts `assertSimulationEquivalent(state, reloaded)`.
   */
  verifySaveLoadRoundTrip?: boolean;
}

/**
 * Run every registered GameState invariant, collecting all failures so a single
 * counterexample reports every violated invariant at once.
 */
export function assertGameStateInvariants(
  state: GameState,
  options?: string | AssertGameStateInvariantsOptions,
): void {
  const opts: AssertGameStateInvariantsOptions = typeof options === 'string'
    ? { context: options }
    : (options ?? {});
  const failures: string[] = [];
  const violations = formatGameStateViolations(collectGameStateViolations(state));
  if (violations) failures.push(violations.slice(violations.indexOf('\n\n') + 2));

  if (opts.verifySaveLoadRoundTrip) {
    try {
      const serialized = JSON.parse(JSON.stringify(state)) as GameState;
      const reloaded = migrateSaveToCurrent(serialized);
      assertSimulationEquivalent(state, reloaded, 'save-load-round-trip');
    } catch (error) {
      failures.push((error as Error).message);
    }
  }

  if (failures.length > 0) {
    const where = opts.context ? ` (${opts.context})` : '';
    throw new GameStateInvariantError(`game-state invariants violated${where}:\n\n${failures.join('\n\n')}`);
  }
}
