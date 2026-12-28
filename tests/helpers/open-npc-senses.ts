/** #2311: senses for a test that exercises beast planning on a bare map: nothing hidden, no zones of control. */
import type { GameMap } from '@/core/types';
import { forecastExpectedCombatResult } from '@/systems/battle-forecast';
import type { NpcWorldSenses } from '@/systems/npc-tactics-shared';

export function openNpcSenses(map: GameMap): NpcWorldSenses {
  return {
    isHidden: () => false,
    zoneOfControlKeys: () => new Set(),
    forecast: (attacker, defender) => forecastExpectedCombatResult(attacker, defender, map),
  };
}
