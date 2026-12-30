/** #2311: senses for a test that exercises beast planning on a bare map: nothing hidden, no zones of control. */
import type { GameMap } from '@/core/types';
import { forecastExpectedCombatResult } from '@/domain/combat/battle-forecast.queries';
import type { NpcWorldSenses } from '@/domain/combat/npc-tactics-shared.queries';

export function openNpcSenses(map: GameMap): NpcWorldSenses {
  return {
    isHidden: () => false,
    zoneOfControlKeys: () => new Set(),
    forecast: (attacker, defender) => forecastExpectedCombatResult(attacker, defender, map),
  };
}
