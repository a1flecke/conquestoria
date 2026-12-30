import type { GameSession } from '@/application/ports';
import {
  createUnitActionCommand,
  dispatchCommand,
  type CommandRevision,
  type UnitActionOutcome,
  type UnitCommandAction,
} from '@/engine/commands';
import { publish, type EventBus } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import { commitAcceptedCommand } from './command-move-dispatch';

type SessionGameState = ReturnType<GameSession['getState']>;

export interface PlayerUnitActionDispatchDeps {
  readonly session: GameSession;
  readonly bus: EventBus;
}

export type PlayerUnitActionDispatchResult = Result<
  {
    readonly state: SessionGameState;
    readonly commandSequence: number;
    readonly outcome: UnitActionOutcome;
  },
  string,
  { readonly state: SessionGameState; readonly message?: string }
>;

export function dispatchPlayerUnitActionCommand(
  deps: PlayerUnitActionDispatchDeps,
  params: {
    readonly action: UnitCommandAction;
    readonly expectedRevision?: CommandRevision;
  },
): PlayerUnitActionDispatchResult {
  const before = deps.session.getState();
  const actorCivId = before.currentPlayer;
  const expectedRevision = params.expectedRevision ?? {
    turn: before.turn,
    commandSequence: before.commandSequence ?? 0,
  };
  const command = createUnitActionCommand({
    actor: { kind: 'human', civId: actorCivId },
    expectedRevision,
    action: params.action,
  });
  const dispatched = dispatchCommand(before, command);
  if (!dispatched.ok) {
    return {
      ok: false,
      state: before,
      reason: dispatched.unitActionRejection?.reason ?? dispatched.reason,
      ...(dispatched.unitActionRejection?.message !== undefined
        ? { message: dispatched.unitActionRejection.message }
        : dispatched.detail !== undefined
          ? { message: dispatched.detail }
          : {}),
    };
  }
  if (dispatched.outcome.kind !== 'unit:action') {
    return { ok: false, state: before, reason: 'unexpected-outcome' };
  }
  commitAcceptedCommand(deps, dispatched, command);
  return {
    ok: true,
    state: dispatched.state,
    commandSequence: dispatched.commandSequence,
    outcome: dispatched.outcome,
  };
}

export function dispatchStandaloneHumanUnitAction(
  deps: {
    readonly getState: () => SessionGameState;
    readonly commit: (state: SessionGameState) => void;
    readonly bus?: EventBus;
  },
  action: UnitCommandAction,
): PlayerUnitActionDispatchResult {
  const before = deps.getState();
  const command = createUnitActionCommand({
    actor: { kind: 'human', civId: before.currentPlayer },
    expectedRevision: {
      turn: before.turn,
      commandSequence: before.commandSequence ?? 0,
    },
    action,
  });
  const dispatched = dispatchCommand(before, command);
  if (!dispatched.ok) {
    return {
      ok: false,
      state: before,
      reason: dispatched.unitActionRejection?.reason ?? dispatched.reason,
      ...(dispatched.unitActionRejection?.message !== undefined
        ? { message: dispatched.unitActionRejection.message }
        : dispatched.detail !== undefined
          ? { message: dispatched.detail }
          : {}),
    };
  }
  if (dispatched.outcome.kind !== 'unit:action') {
    return { ok: false, state: before, reason: 'unexpected-outcome' };
  }
  deps.commit(dispatched.state);
  if (deps.bus && dispatched.events.length > 0) {
    publish(deps.bus, dispatched.events);
  }
  return {
    ok: true,
    state: dispatched.state,
    commandSequence: dispatched.commandSequence,
    outcome: dispatched.outcome,
  };
}
