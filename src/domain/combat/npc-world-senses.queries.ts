/**
 * #2311: the world-backed `NpcWorldSenses`. It sits above concealment and combat, which themselves use the beast code,
 * so the round phases build it and hand it down.
 */
import type { GameState } from '@/core/types';
import { resolveCombatEra } from '@/domain/research';
import { forecastExpectedCombatResult } from './battle-forecast.queries';
import { buildCombatContextForDefender } from './combat-context.queries';
import { isUnitConcealedFrom } from '@/domain/visibility';
import type { NpcWorldSenses } from './npc-tactics-shared.queries';
import { getZoneOfControlKeys } from '@/domain/units';

export function createNpcWorldSenses(state: GameState, ownerId: string): NpcWorldSenses {
  return {
    isHidden: unit => isUnitConcealedFrom(state, unit, ownerId),
    zoneOfControlKeys: mover => getZoneOfControlKeys(state, mover, source => !isUnitConcealedFrom(state, source, ownerId)),
    forecast: (attacker, defender) => forecastExpectedCombatResult(
      attacker,
      defender,
      state.map,
      buildCombatContextForDefender(state, attacker, defender),
      resolveCombatEra(state, attacker, defender),
      state,
    ),
  };
}
