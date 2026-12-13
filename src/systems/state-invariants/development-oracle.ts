import type { GameState } from '@/core/types';
import { collectGameStateViolations, formatGameStateViolations, GameStateInvariantError } from './index';

// `import.meta.env` is absent when a `tsx` script loads game code outside Vite and Vitest.
const viteEnv = (import.meta as { readonly env?: { readonly DEV?: boolean } }).env;
const RUN_DEVELOPMENT_ORACLE = viteEnv?.DEV === true;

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
  if (!RUN_DEVELOPMENT_ORACLE) return;
  const checked = options.seatAssignedByCaller ? withSeatOnLivingCivilization(state) : state;
  const message = formatGameStateViolations(collectGameStateViolations(checked), context);
  if (message) throw new GameStateInvariantError(message);
}

function withSeatOnLivingCivilization(state: GameState): GameState {
  if (state.gameOver || state.civilizations[state.currentPlayer]?.isEliminated !== true) return state;
  const living = Object.keys(state.civilizations).sort().find(id => state.civilizations[id]?.isEliminated !== true);
  return living ? { ...state, currentPlayer: living } : state;
}
