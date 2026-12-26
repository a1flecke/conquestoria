import type { EspionageCivState, GameState, Spy } from '@/core/types';

/** `state` with `civId`'s espionage record replaced. */
export function withEspionageCiv(state: GameState, civId: string, civState: EspionageCivState): GameState {
  return { ...state, espionage: { ...state.espionage, [civId]: civState } };
}

/** End the assignment and clear its target, station, and vision together. */
export function returnSpyHome(spy: Spy, cooldownTurns?: number): Spy {
  return {
    ...spy,
    status: cooldownTurns === undefined ? 'idle' : 'cooldown',
    cooldownTurns: cooldownTurns ?? spy.cooldownTurns,
    targetCivId: null,
    targetCityId: null,
    infiltrationCityId: null,
    cityVisionTurnsLeft: 0,
    position: null,
    currentMission: null,
  };
}
