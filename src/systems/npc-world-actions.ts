/**
 * #2312: how a world actor's orders are carried out: a march walked along the planned route, and one attack applied
 * the way every other fight is.
 */
import type { GameState, HexCoord } from '@/core/types';
import { resolveCombatEra } from '@/domain/research';
import type { EventBus } from '@/kernel/event-bus';
import { resolveUnitVsUnitAttack } from './attack-targeting';
import { buildCombatContextForDefender } from './combat-context';
import { applyCombatOutcomeToState } from './combat-reward-system';
import { deterministicCombatSeed, resolveCombat } from './combat-system';
import { emitMinorCivQuestTransitions } from './quest-chain-system';
import { fallbackMovementCommandPort, type MovementCommandPort } from './movement-command-port';
import { buildCombatPresentation } from '@/domain/visibility';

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
    const moved = movementPort.dispatchMove(next, { actor: { kind: 'world' }, unitId, to: step, bus });
    if (!moved.ok) break;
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
): GameState {
  const attacker = state.units[attackerId];
  const defender = state.units[defenderId];
  if (
    !attacker
    || !defender
    || attacker.hasActed
    || !Number.isFinite(attacker.health)
    || attacker.health <= 0
    || !Number.isFinite(defender.health)
    || defender.health <= 0
  ) return state;
  if (!resolveUnitVsUnitAttack(state, attacker, defender, { requireVisibility: false }).ok) return state;
  const seed = deterministicCombatSeed(state.gameId, state.turn, attacker.id, defender.id);
  const result = resolveCombat(
    attacker,
    defender,
    state.map,
    seed,
    buildCombatContextForDefender(state, attacker, defender),
    resolveCombatEra(state, attacker, defender),
    state,
  );
  const presentation = buildCombatPresentation(state, result, attacker, defender);
  const applied = applyCombatOutcomeToState(state, result, seed, bus);
  emitMinorCivQuestTransitions(bus, applied.questTransitions);
  bus.emit('combat:resolved', {
    result,
    ...presentation,
    attackerCaptureKind: applied.attackerCaptureKind,
    defenderCaptureKind: applied.defenderCaptureKind,
  });
  for (const reward of applied.rewards) {
    bus.emit('combat:reward-earned', { reward });
  }
  return applied.state;
}
