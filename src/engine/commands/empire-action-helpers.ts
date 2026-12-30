import { publish, type EventBus } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import { dispatchCommand } from './dispatch';
import {
  createEmpireActionCommand,
  createEspionageActionCommand,
  type EmpireActionOutcome,
  type EmpireCommandAction,
  type EspionageActionOutcome,
  type EspionageCommandAction,
} from './empire-action-types';
import type { CommandActor } from './command-core-types';

type EngineGameState = Parameters<typeof dispatchCommand>[0];

export type EngineEmpireActionResult = Result<
  { readonly state: EngineGameState; readonly outcome: EmpireActionOutcome },
  string,
  { readonly state: EngineGameState; readonly message?: string }
>;

export type EngineEspionageActionResult = Result<
  { readonly state: EngineGameState; readonly outcome: EspionageActionOutcome },
  string,
  { readonly state: EngineGameState; readonly message?: string }
>;

export function dispatchEngineEmpireAction(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly action: EmpireCommandAction;
    readonly bus?: EventBus;
  },
): EngineEmpireActionResult {
  const result = dispatchCommand(
    state,
    createEmpireActionCommand({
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
      reason: result.empireActionRejection?.reason ?? result.reason,
      ...(result.empireActionRejection?.message !== undefined
        ? { message: result.empireActionRejection.message }
        : result.detail !== undefined
          ? { message: result.detail }
          : {}),
    };
  }
  if (params.bus && result.events.length > 0) {
    publish(params.bus, result.events);
  }
  if (result.outcome.kind !== 'empire:action') {
    return { ok: false, state, reason: 'unexpected-outcome' };
  }
  return {
    ok: true,
    state: result.state,
    outcome: result.outcome,
  };
}

export function dispatchEngineEspionageAction(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly action: EspionageCommandAction;
    readonly bus?: EventBus;
  },
): EngineEspionageActionResult {
  const result = dispatchCommand(
    state,
    createEspionageActionCommand({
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
      reason: result.espionageActionRejection?.reason ?? result.reason,
      ...(result.espionageActionRejection?.message !== undefined
        ? { message: result.espionageActionRejection.message }
        : result.detail !== undefined
          ? { message: result.detail }
          : {}),
    };
  }
  if (params.bus && result.events.length > 0) {
    publish(params.bus, result.events);
  }
  if (result.outcome.kind !== 'espionage:action') {
    return { ok: false, state, reason: 'unexpected-outcome' };
  }
  return {
    ok: true,
    state: result.state,
    outcome: result.outcome,
  };
}
