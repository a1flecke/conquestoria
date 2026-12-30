import type { EventBus } from '@/kernel/event-bus';
import type { HexCoord } from '@/kernel/hex';
import type { Result } from '@/kernel/result';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import type { PirateActionEvent } from '@/systems/pirate-actions';
import { dispatchCommand } from './dispatch';
import {
  createDiplomacyActionCommand,
  createResolveCrisisChoiceCommand,
  type CrisisChoiceAction,
  type CrisisChoiceFailureReason,
  type DiplomacyCommandAction,
  type DiplomacyCommandFailureReason,
} from './diplomacy-crisis-types';
import type { CommandActor, CommandResult } from './types';

type EngineGameState = Parameters<typeof dispatchCommand>[0];

function flushEvents(bus: EventBus | undefined, events: Extract<CommandResult, { ok: true }>['events']): void {
  if (!bus || events.length === 0) return;
  const buffer = new GameEventBuffer();
  buffer.enqueue(events);
  buffer.commitTo(bus);
}

function currentRevision(state: EngineGameState): { readonly turn: number; readonly commandSequence: number } {
  return {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
}

export type EngineCrisisChoiceResult = Result<
  {
    readonly state: EngineGameState;
    readonly message: string;
    readonly goldCost?: number;
    readonly pirateEvents?: readonly PirateActionEvent[];
    readonly homelandOptionCoord?: Readonly<HexCoord>;
  },
  CrisisChoiceFailureReason | 'unauthorized',
  {
    readonly state: EngineGameState;
    readonly message: string;
    readonly goldCost?: number;
    readonly techId?: string;
  }
>;

export function dispatchEngineCrisisChoice(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly choice: CrisisChoiceAction;
    readonly bus?: EventBus;
  },
): EngineCrisisChoiceResult {
  const command = createResolveCrisisChoiceCommand({
    actor: params.actor,
    expectedRevision: currentRevision(state),
    choice: params.choice,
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
  flushEvents(params.bus, result.events);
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

export type EngineDiplomacyActionResult = Result<
  {
    readonly state: EngineGameState;
    readonly resolved: boolean;
  },
  DiplomacyCommandFailureReason | 'unauthorized',
  {
    readonly state: EngineGameState;
    readonly message: string;
  }
>;

export function dispatchEngineDiplomacyAction(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly action: DiplomacyCommandAction;
    readonly bus?: EventBus;
    /** Optional post-dispatch predicate (e.g. AI gold reserve check) before flushing events. */
    readonly acceptState?: (nextState: EngineGameState) => boolean;
  },
): EngineDiplomacyActionResult {
  const command = createDiplomacyActionCommand({
    actor: params.actor,
    expectedRevision: currentRevision(state),
    action: params.action,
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
  if (params.acceptState && !params.acceptState(result.state)) {
    return {
      ok: false,
      state,
      reason: 'not-available',
      message: 'Budget guard declined this action.',
    };
  }
  flushEvents(params.bus, result.events);
  return {
    ok: true,
    state: result.state,
    resolved: result.outcome.resolved,
  };
}
