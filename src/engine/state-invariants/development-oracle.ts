import type { GameState } from '@/core/types';
import { collectGameStateViolations, formatGameStateViolations, GameStateInvariantError } from './index';

// No `import.meta` here: Playwright e2e specs import `scenario-builder` (and transitively `dispatch` ->
// `completed-round-orchestrator`) under Node's CommonJS loader, where `import.meta` is a SyntaxError
// (see `invariant.ts` and `published-state-freeze.ts`).
// Under Vitest (`VITEST` / `NODE_ENV === 'test'`) this defaults to `true`; under `tsx` scripts and
// Playwright fixtures it defaults to `false`; in the browser `bootstrap` installs `import.meta.env.DEV`.
const nodeEnv = (globalThis as {
  readonly process?: { readonly env?: { readonly VITEST?: string; readonly NODE_ENV?: string } };
}).process?.env;
let runDevelopmentOracle = nodeEnv?.VITEST === 'true' || nodeEnv?.NODE_ENV === 'test';

/** Installed by the composition root: run in dev/e2e browser builds, skip in production builds. */
export function installDevelopmentOracleDefault(enabled: boolean): void {
  runDevelopmentOracle = enabled;
}

export interface DevelopmentOracleOptions {
  /**
   * The caller, not the state, decides who holds the seat next. A completed round starts from the last human seat to
   * end its turn; that civilization can be conquered during the round while the game goes on, and the hot-seat flow
   * moves the seat afterwards (`resolveHotSeatPostSimulation`). Only `currentPlayer` is exempted; every other trace
   * of an eliminated civilization is still checked.
   */
  readonly seatAssignedByCaller?: boolean;
}

/**
 * #1995: in development, tests and e2e (`import.meta.env.DEV`), a state that breaks an invariant throws here, so the
 * step that produced it fails with the broken relationship named instead of saving a corrupted game. Production builds
 * skip it; they check at autosave instead and never block the save.
 */
export function assertStateInvariantsInDevelopment(
  state: GameState,
  context: string,
  options: DevelopmentOracleOptions = {},
): void {
  if (!runDevelopmentOracle) return;
  const checked = options.seatAssignedByCaller ? withSeatOnLivingCivilization(state) : state;
  const message = formatGameStateViolations(collectGameStateViolations(checked), context);
  if (message) throw new GameStateInvariantError(message);
}

function withSeatOnLivingCivilization(state: GameState): GameState {
  if (state.gameOver || state.civilizations[state.currentPlayer]?.isEliminated !== true) return state;
  const living = Object.keys(state.civilizations).sort().find(id => state.civilizations[id]?.isEliminated !== true);
  return living ? { ...state, currentPlayer: living } : state;
}
