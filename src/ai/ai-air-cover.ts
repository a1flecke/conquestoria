import { getAirBasePosition, getLegalRebaseDestinations } from '@/systems/air-base-loss';
import { mapDistance } from '@/systems/hex-utils';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getObservedUnitForViewer } from '@/systems/viewer-intel';
import { isAIHostileOwner } from './ai-hostility';
import type { HexCoord, Unit } from './ai-perception';
import type { AITacticalContext } from './ai-tactics-prediction';

/**
 * Above every strike a fighter can rank (unit strikes 650 + cost/10, city strikes 620 + 2 x HP lost + 60): a fighter
 * covers what it guards before it strikes when enemy bombers it can see could reach that cover (#1934). Before, any
 * visible unit in range was a strike target that outranked the intercept stance, so the AI intercepted only when it
 * had nothing to strike.
 */
export const AIR_COVER_INTERCEPT_SCORE = 800;

/**
 * Below standing on intercept where the fighter already covers (800), so a fighter that has arrived stays, and above
 * the strikes it gives up to move: a fighter whose own base no visible bomber can reach goes where one can (#1934).
 */
export const AIR_COVER_REBASE_SCORE = 780;

/**
 * What an interceptor based at `position` should guard against, from hostile units the actor can observe (fog and concealment,
 * #1830): `'strike-aircraft'` when a based enemy aircraft that can strike reaches the fighter's cover (its own
 * operational range plus the fighter's), `'unit'` when only some other hostile unit is in the fighter's range.
 */
export function observedInterceptThreat(
  { state, actorId }: AITacticalContext,
  position: HexCoord,
  range: number,
): 'strike-aircraft' | 'unit' | null {
  let threat: 'unit' | null = null;
  for (const candidate of Object.values(state.units)) {
    if (candidate.owner === actorId) continue;
    const distance = mapDistance(state.map, candidate.position, position);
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

/**
 * The first legal rebase destination (in `getLegalRebaseDestinations` order) from which `unit` would cover against a
 * visible hostile strike aircraft, for a fighter whose current base covers against none.
 */
export function airCoverRebaseDestination(context: AITacticalContext, unit: Unit, range: number) {
  return getLegalRebaseDestinations(context.state, unit.id)
    .find(base => observedInterceptThreat(context, getAirBasePosition(context.state, base), range) === 'strike-aircraft');
}
