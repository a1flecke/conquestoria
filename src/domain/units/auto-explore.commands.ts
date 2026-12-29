import type { GameState } from '@/core/types';
import { withUnit } from '@/domain/civs';
import type { EventBus } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import type { Refused } from '@/kernel/result';
import { type AutoExploreLeash, chooseAutoExploreMove } from './auto-explore.queries';
import { fallbackMovementCommandPort, type MovementCommandPort } from './movement-command-port.commands';
import type { ExecuteUnitMoveResult } from './movement.commands';

/** Every active order returns the state to adopt. A trapped unit stops without moving. */
export function applyAutoExploreOrder(
  state: GameState,
  unitId: string,
  options: { bus?: EventBus; leash?: AutoExploreLeash; movementPort?: MovementCommandPort } = {},
): (ExecuteUnitMoveResult & { state: GameState }) | (Refused<'no-target'> & { state: GameState }) | null {
  const unit = state.units[unitId];
  if (!unit?.automation || unit.automation.mode !== 'auto-explore') {
    return null;
  }

  const order = chooseAutoExploreMove(state, unitId, options.leash);
  if (!order) {
    const { automation: _automation, ...unitWithoutAutomation } = unit;
    return {
      ok: false,
      reason: 'no-target',
      state: withUnit(state, unitWithoutAutomation),
    };
  }

  const movementPort = options.movementPort ?? fallbackMovementCommandPort;
  const result = movementPort.dispatchMove(state, {
    actor: { kind: 'automation', civId: unit.owner },
    unitId,
    to: order.to,
    bus: options.bus,
  });
  if (!result.ok) {
    return { ...result, state };
  }
  // #1199: operate on the executor's returned state, not the input; callers
  // commit/thread `result.state`.
  const movedUnit = result.state.units[unitId];
  let nextState = result.state;
  if (movedUnit) {
    nextState = withUnit(result.state, {
          ...movedUnit,
          automation: {
            mode: 'auto-explore',
            startedTurn: unit.automation.startedTurn,
            lastTargets: [...unit.automation.lastTargets, hexKey(order.to)].slice(-4),
          },
        });
  }
  return { ...result, state: nextState };
}
