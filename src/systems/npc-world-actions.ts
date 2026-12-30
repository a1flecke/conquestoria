/**
 * #2312 / #2462: how a world actor's orders are carried out: a march walked along the planned route, and one attack
 * dispatched through the canonical unit-attack command port.
 */
import type { GameState, HexCoord } from '@/core/types';
import { publish, type EventBus } from '@/kernel/event-bus';
import { fallbackCombatCommandPort, type CombatCommandPort } from './combat-command-port';
import { fallbackMovementCommandPort, type MovementCommandPort } from '@/domain/units';

/**
 * Walks `path` one tile at a time, so the executor takes the way the planner found and no other. It stops where a step
 * is refused or an enemy's zone of control holds the unit.
 */
export function walkNpcRoute(
  state: GameState,
  unitId: string,
  path: readonly HexCoord[],
  bus?: EventBus,
  movementPort: MovementCommandPort = fallbackMovementCommandPort,
): GameState {
  let next = state;
  for (const step of path) {
    const unit = next.units[unitId];
    if (!unit || unit.hasActed || !Number.isFinite(unit.movementPointsLeft) || unit.movementPointsLeft <= 0) break;
    const moved = movementPort.dispatchMove(next, { actor: { kind: 'world' }, unitId, to: step });
    if (!moved.ok) break;
    publish(bus, moved.events);
    next = moved.state;
    if (moved.stopReason) break;
  }
  return next;
}

/** One world actor's attack, refused under the same rules as anyone's. */
export function resolveWorldActorAttack(
  state: GameState,
  attackerId: string,
  defenderId: string,
  bus: EventBus,
  combatPort: CombatCommandPort = fallbackCombatCommandPort,
): GameState {
  const result = combatPort.dispatchAttackTarget(state, {
    actor: { kind: 'world' },
    attackerId,
    targetUnitId: defenderId,
    bus,
  });
  return result.ok ? result.state : state;
}
