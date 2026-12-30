import {
  createDiplomacyActionCommand,
  createResolveCrisisChoiceCommand,
  dispatchCommand,
  type CommandRevision,
  type CrisisChoiceAction,
  type DiplomacyCommandAction,
  type EngineCrisisChoiceResult,
  type EngineDiplomacyActionResult,
} from '@/engine/commands';
import {
  commitAcceptedCommand,
  type PlayerMoveDispatchDeps,
} from './command-move-dispatch';

export interface PlayerCrisisChoiceDispatchInput {
  readonly choice: CrisisChoiceAction;
  readonly expectedRevision?: CommandRevision;
}

export function dispatchPlayerCrisisChoiceCommand(
  deps: PlayerMoveDispatchDeps,
  input: PlayerCrisisChoiceDispatchInput,
): EngineCrisisChoiceResult {
  const state = deps.session.getState();
  const expectedRevision = input.expectedRevision ?? {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const command = createResolveCrisisChoiceCommand({
    actor: { kind: 'human', civId: state.currentPlayer },
    expectedRevision,
    choice: input.choice,
  });

  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.crisisChoiceRejection) {
      return {
        ok: false,
        state,
        reason: result.crisisChoiceRejection.reason,
        message: result.crisisChoiceRejection.message,
        ...(result.crisisChoiceRejection.goldCost !== undefined
          ? { goldCost: result.crisisChoiceRejection.goldCost }
          : {}),
        ...(result.crisisChoiceRejection.techId !== undefined
          ? { techId: result.crisisChoiceRejection.techId }
          : {}),
      };
    }
    return {
      ok: false,
      state,
      reason: 'unauthorized',
      message: result.detail ?? result.reason,
    };
  }
  if (result.outcome.kind !== 'crisis:resolve-choice') {
    throw new Error(`Unexpected command outcome ${result.outcome.kind} for crisis:resolve-choice`);
  }

  commitAcceptedCommand(deps, result, command);
  return {
    ok: true,
    state: result.state,
    message: result.outcome.message,
    ...(result.outcome.goldCost !== undefined ? { goldCost: result.outcome.goldCost } : {}),
    ...(result.outcome.pirateEvents !== undefined ? { pirateEvents: result.outcome.pirateEvents } : {}),
    ...(result.outcome.homelandOptionCoord !== undefined
      ? { homelandOptionCoord: result.outcome.homelandOptionCoord }
      : {}),
  };
}

export interface PlayerDiplomacyDispatchInput {
  readonly action: DiplomacyCommandAction;
  readonly expectedRevision?: CommandRevision;
}

export function dispatchPlayerDiplomacyCommand(
  deps: PlayerMoveDispatchDeps,
  input: PlayerDiplomacyDispatchInput,
): EngineDiplomacyActionResult {
  const state = deps.session.getState();
  const expectedRevision = input.expectedRevision ?? {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const command = createDiplomacyActionCommand({
    actor: { kind: 'human', civId: state.currentPlayer },
    expectedRevision,
    action: input.action,
  });

  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.diplomacyRejection) {
      return {
        ok: false,
        state,
        reason: result.diplomacyRejection.reason,
        message: result.diplomacyRejection.message,
      };
    }
    return {
      ok: false,
      state,
      reason: 'unauthorized',
      message: result.detail ?? result.reason,
    };
  }
  if (result.outcome.kind !== 'diplomacy:action') {
    throw new Error(`Unexpected command outcome ${result.outcome.kind} for diplomacy:action`);
  }

  commitAcceptedCommand(deps, result, command);
  return {
    ok: true,
    state: result.state,
    resolved: result.outcome.resolved,
  };
}
