import type { GameSession } from '@/application/ports';
import {
  createEmpireActionCommand,
  createEspionageActionCommand,
  dispatchCommand,
  type CommandRevision,
  type EmpireActionOutcome,
  type EmpireCommandAction,
  type EspionageActionOutcome,
  type EspionageCommandAction,
} from '@/engine/commands';
import type { EventBus } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import { commitAcceptedCommand } from './command-move-dispatch';

type SessionGameState = ReturnType<GameSession['getState']>;

export interface PlayerEmpireDispatchDeps {
  readonly session: GameSession;
  readonly bus: EventBus;
}

export type PlayerEmpireActionResult = Result<
  {
    readonly state: SessionGameState;
    readonly commandSequence: number;
    readonly outcome: EmpireActionOutcome;
  },
  string,
  { readonly state: SessionGameState; readonly message?: string }
>;

export type PlayerEspionageActionResult = Result<
  {
    readonly state: SessionGameState;
    readonly commandSequence: number;
    readonly outcome: EspionageActionOutcome;
  },
  string,
  { readonly state: SessionGameState; readonly message?: string }
>;

export function dispatchPlayerEmpireActionCommand(
  deps: PlayerEmpireDispatchDeps,
  params: {
    readonly action: EmpireCommandAction;
    readonly expectedRevision?: CommandRevision;
  },
): PlayerEmpireActionResult {
  const before = deps.session.getState();
  const expectedRevision = params.expectedRevision ?? {
    turn: before.turn,
    commandSequence: before.commandSequence ?? 0,
  };
  const command = createEmpireActionCommand({
    actor: { kind: 'human', civId: before.currentPlayer },
    expectedRevision,
    action: params.action,
  });
  const dispatched = dispatchCommand(before, command);
  if (!dispatched.ok) {
    return {
      ok: false,
      state: before,
      reason: dispatched.empireActionRejection?.reason ?? dispatched.reason,
      ...(dispatched.empireActionRejection?.message !== undefined
        ? { message: dispatched.empireActionRejection.message }
        : dispatched.detail !== undefined
          ? { message: dispatched.detail }
          : {}),
    };
  }
  if (dispatched.outcome.kind !== 'empire:action') {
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

export function dispatchPlayerEspionageActionCommand(
  deps: PlayerEmpireDispatchDeps,
  params: {
    readonly action: EspionageCommandAction;
    readonly expectedRevision?: CommandRevision;
  },
): PlayerEspionageActionResult {
  const before = deps.session.getState();
  const expectedRevision = params.expectedRevision ?? {
    turn: before.turn,
    commandSequence: before.commandSequence ?? 0,
  };
  const command = createEspionageActionCommand({
    actor: { kind: 'human', civId: before.currentPlayer },
    expectedRevision,
    action: params.action,
  });
  const dispatched = dispatchCommand(before, command);
  if (!dispatched.ok) {
    return {
      ok: false,
      state: before,
      reason: dispatched.espionageActionRejection?.reason ?? dispatched.reason,
      ...(dispatched.espionageActionRejection?.message !== undefined
        ? { message: dispatched.espionageActionRejection.message }
        : dispatched.detail !== undefined
          ? { message: dispatched.detail }
          : {}),
    };
  }
  if (dispatched.outcome.kind !== 'espionage:action') {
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
