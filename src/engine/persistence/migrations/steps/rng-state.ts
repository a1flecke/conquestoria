import type { GameState } from '../types';
import { createInitialSimulationRngState, isValidSimulationRngState } from '@/kernel/simulation-rng';

/**
 * Schema 44 (#2456 M1.2): ensures every hydrated save carries a versioned `rngState`
 * explicitly documenting stateless keyed simulation streams and storing any
 * checkpoint-resumable stream cursors. Older saves without `rngState` upcast once
 * to `{ version: 1, defaultStreamLifetime: 'stateless-between-actions', streams: {} }`;
 * saves already carrying a valid `rngState` preserve every stream cursor verbatim.
 */
export function migrateRngState(state: GameState): GameState {
  if (isValidSimulationRngState(state.rngState)) {
    return state;
  }
  return { ...state, rngState: createInitialSimulationRngState() };
}
