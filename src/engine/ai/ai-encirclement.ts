import type { AIStrategicPlan } from '@/core/types/ai';
import type { GameState, HexCoord, Unit } from './ai-perception';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getOperationalRoute, type AIOperationalRouting } from './ai-operational-routing';

/** Reaching the far side of the six tiles beside a city adds at most this many steps to the way in. */
const MAX_ENCIRCLING_DETOUR = 3;

/**
 * #2210: the way to a free side of a besieged city, for an attacker whose own shortest way in ends on a tile a friend
 * already attacks from. A unit moves only along its route, so every later attacker stood behind the first and waited:
 * in lh-hotseat-medium ai-2 fought one warrior for 80 rounds from one tile, with the tile next to it free. One attack
 * a round (about 24 health) barely outpaces what the garrison heals in its city (20), so the city never fell.
 *
 * `null` when the unit has no such problem (its way in is free, or it already stands beside the city) or no free side
 * within `MAX_ENCIRCLING_DETOUR` steps of its own way; it then waits its turn as before.
 */
export function getEncirclingRoute(
  state: GameState,
  plan: AIStrategicPlan,
  unit: Unit,
  routing: AIOperationalRouting,
): HexCoord[] | null {
  if (plan.objective !== 'capture' || unit.transportId
    || (UNIT_DEFINITIONS[unit.type].domain ?? 'land') !== 'land') return null;
  const target = plan.target.lastKnownPosition;
  const sides = new Set(mapNeighbors(state.map, target).map(hexKey));
  if (sides.has(hexKey(unit.position))) return null;
  const held = new Set(Object.values(state.units)
    .filter(other => other.owner === unit.owner
      && other.id !== unit.id
      && !other.transportId
      && !other.airBase
      && Number.isFinite(other.health)
      && other.health > 0
      && sides.has(hexKey(other.position)))
    .map(other => hexKey(other.position)));
  if (held.size === 0) return null;
  const direct = getOperationalRoute(state, unit, target, routing);
  const wayIn = direct?.at(-2);
  if (!direct || !wayIn || !held.has(hexKey(wayIn))) return null;
  const around = getOperationalRoute(state, unit, target, routing, held);
  return around && around.length <= direct.length + MAX_ENCIRCLING_DETOUR ? around : null;
}
