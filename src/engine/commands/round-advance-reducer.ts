import { EventBus } from '@/kernel/event-bus';
import {
  runCompletedRound,
  type CompletedRoundPhases,
} from '@/engine/turn/completed-round-orchestrator';
import { rejectCommand } from './city-tech-reducers';
import type { RoundAdvanceCommand, RoundAdvanceOutcome } from './empire-action-types';
import type { CommandResult } from './types';

type ReducerGameState = CommandResult['state'];

let registeredCampaignRoundPhases: CompletedRoundPhases | null = null;

/**
 * Registers the canonical campaign round phase pipeline (`improvements` -> `majors` -> `world` -> `postprocess`)
 * for `round:advance` dispatch without creating a static import cycle between `dispatch.ts` and `ai-round-scheduler.ts` / `turn-manager.ts`.
 */
export function registerCampaignRoundPhases(phases: CompletedRoundPhases): void {
  registeredCampaignRoundPhases = phases;
}

export function reduceRoundAdvance(
  state: ReducerGameState,
  command: RoundAdvanceCommand,
  phasesOverride?: CompletedRoundPhases,
): CommandResult<RoundAdvanceOutcome> {
  if (command.actor.kind === 'ai' || command.actor.kind === 'automation') {
    return rejectCommand(state, 'unauthorized-actor', {
      detail: 'Only the active human seat or world scheduler may advance a completed round.',
    });
  }
  const phases = phasesOverride ?? registeredCampaignRoundPhases;
  if (!phases) {
    return rejectCommand(state, 'round-failed', {
      detail: 'No completed-round phase pipeline is registered.',
    });
  }
  const fromTurn = state.turn;
  const result = runCompletedRound(state, new EventBus(), phases);
  if (!result.ok) {
    return rejectCommand(state, 'round-failed', {
      detail: result.error instanceof Error ? result.error.message : String(result.error),
    });
  }
  const baseSequence = state.commandSequence ?? 0;
  const rawNextSeq = result.state.commandSequence ?? 0;
  const nextSequence = rawNextSeq > baseSequence ? rawNextSeq : baseSequence + 1;
  const nextState: ReducerGameState = result.state.commandSequence === nextSequence
    ? result.state
    : { ...result.state, commandSequence: nextSequence };
  return {
    ok: true,
    state: nextState,
    commandSequence: nextSequence,
    events: result.events.drain(),
    outcome: {
      kind: 'round:advance',
      fromTurn,
      toTurn: nextState.turn,
    },
  };
}
