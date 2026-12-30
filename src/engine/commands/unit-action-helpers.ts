import { publish, type EventBus } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import { dispatchCommand } from './dispatch';
import { createUnitActionCommand, type UnitActionOutcome, type UnitCommandAction } from './unit-action-types';
import type { CommandActor } from './command-core-types';

type EngineGameState = Parameters<typeof dispatchCommand>[0];

export type EngineUnitActionResult = Result<
  { readonly state: EngineGameState; readonly outcome: UnitActionOutcome },
  string,
  { readonly state: EngineGameState; readonly message?: string }
>;

export function dispatchEngineUnitAction(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly action: UnitCommandAction;
    readonly bus?: EventBus;
  },
): EngineUnitActionResult {
  const result = dispatchCommand(
    state,
    createUnitActionCommand({
      actor: params.actor,
      expectedRevision: {
        turn: state.turn,
        commandSequence: state.commandSequence ?? 0,
      },
      action: params.action,
    }),
  );
  if (!result.ok) {
    return {
      ok: false,
      state,
      reason: result.unitActionRejection?.reason ?? result.reason,
      ...(result.unitActionRejection?.message !== undefined
        ? { message: result.unitActionRejection.message }
        : result.detail !== undefined
          ? { message: result.detail }
          : {}),
    };
  }
  if (params.bus && result.events.length > 0) {
    publish(params.bus, result.events);
  }
  if (result.outcome.kind !== 'unit:action') {
    return { ok: false, state, reason: 'unexpected-outcome' };
  }
  return {
    ok: true,
    state: result.state,
    outcome: result.outcome,
  };
}
