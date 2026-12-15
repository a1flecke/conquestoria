import type { GameState } from '@/core/types';
import { withdrawOwnSpiesFromCity } from './spy-city-transitions';
import { transferLegendaryWondersForCity } from './legendary-wonder-ownership';

/**
 * What belongs to a city, or is placed in it, when it changes hands: its wonders follow it (#1755), and the new
 * owner's spies inside it come home (#1934). Every path that changes a city's owner (capture, occupation, breakaway
 * reconquest and secession) calls this one function; `legendary-wonder-ownership` is imported only from here
 * (`city-handover-is-the-only-wonder-transfer` in `architecture/module-rules.mjs`), so a new path cannot move the
 * wonders and forget the rest.
 */
export function handOverCity(state: GameState, cityId: string, newOwnerId: string): GameState {
  return withdrawOwnSpiesFromCity(transferLegendaryWondersForCity(state, cityId, newOwnerId), cityId, newOwnerId);
}
