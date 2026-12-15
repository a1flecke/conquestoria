import type { GameState, Unit } from '@/core/types';
import { mapDistance } from '@/systems/hex-utils';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getObservedUnitForViewer } from '@/systems/viewer-intel';
import { isAIHostileOwner } from './ai-hostility';

/**
 * Above every strike a fighter can rank (unit strikes 650 + cost/10, city strikes 620 + 2 x HP lost + 60): a fighter
 * covers what it guards before it strikes when enemy bombers it can see could reach that cover (#1934). Before, any
 * visible unit in range was a strike target that outranked the intercept stance, so the AI intercepted only when it
 * had nothing to strike.
 */
export const AIR_COVER_INTERCEPT_SCORE = 800;

/**
 * What an interceptor at `unit` should guard against, from hostile units `actorId` can observe (fog and concealment,
 * #1830): `'strike-aircraft'` when a based enemy aircraft that can strike reaches the fighter's cover (its own
 * operational range plus the fighter's), `'unit'` when only some other hostile unit is in the fighter's range.
 */
export function observedInterceptThreat(
  state: GameState,
  actorId: string,
  unit: Unit,
  range: number,
): 'strike-aircraft' | 'unit' | null {
  let threat: 'unit' | null = null;
  for (const candidate of Object.values(state.units)) {
    if (candidate.owner === actorId) continue;
    const distance = mapDistance(state.map, candidate.position, unit.position);
    const strikeReach = candidate.airBase && UNIT_DEFINITIONS[candidate.type].airOperation?.missions.includes('strike')
      ? UNIT_DEFINITIONS[candidate.type].airOperation?.operationalRange ?? 0
      : null;
    const covers = strikeReach !== null && distance <= range + strikeReach;
    if (!covers && (threat !== null || distance > range)) continue;
    if (!isAIHostileOwner(state, actorId, candidate.owner)) continue;
    if (getObservedUnitForViewer(state, actorId, candidate) === undefined) continue;
    if (covers) return 'strike-aircraft';
    threat = 'unit';
  }
  return threat;
}
