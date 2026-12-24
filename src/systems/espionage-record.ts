import type { EspionageCivState, GameState } from '@/core/types';

/** `state` with `civId`'s espionage record replaced. */
export function withEspionageCiv(state: GameState, civId: string, civState: EspionageCivState): GameState {
  return { ...state, espionage: { ...state.espionage, [civId]: civState } };
}
