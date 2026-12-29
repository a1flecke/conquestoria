import type { GameState } from '../types';
import { isNonNegativeInteger } from '@/kernel/guards';

/**
 * Schema 43 (#2455 M1.1): ensures every hydrated save carries a non-negative integer
 * `commandSequence`. Older saves predating monotonic action sequencing upcast to `0`;
 * saves that already carry a valid `0` or positive integer preserve it verbatim.
 */
export function migrateCommandSequence(state: GameState): GameState {
  if (isNonNegativeInteger(state.commandSequence)) {
    return state;
  }
  return { ...state, commandSequence: 0 };
}
