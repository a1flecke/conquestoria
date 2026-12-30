import { canonicalHash } from '@/kernel/canonical-serialization';
import type { Result } from '@/kernel/result';
import { dispatchCommand } from './dispatch';
import type {
  AcceptedCommandRecord,
  CommandOutcome,
  CommandRejectionReason,
  DomainEvent,
  GameCommand,
} from './types';

type ReplayGameState = Parameters<typeof dispatchCommand>[0];

export interface ReplayStepRecord {
  readonly index: number;
  readonly command: GameCommand;
  readonly commandSequence: number;
  readonly turn: number;
  readonly stateHash: string;
  readonly rngHash: string;
  readonly events: readonly DomainEvent[];
  readonly outcome: CommandOutcome;
}

export type ReplayCommandLogResult = Result<
  {
    readonly state: ReplayGameState;
    readonly commandSequence: number;
    readonly steps: readonly ReplayStepRecord[];
    readonly events: readonly DomainEvent[];
  },
  'command-rejected' | 'sequence-mismatch',
  {
    readonly failedIndex: number;
    readonly command: GameCommand;
    readonly state: ReplayGameState;
    readonly rejectionReason?: CommandRejectionReason;
    readonly detail?: string;
  }
>;

function unwrapCommandEntry(entry: GameCommand | AcceptedCommandRecord): {
  readonly command: GameCommand;
  readonly expectedResultingSequence?: number;
} {
  if ('command' in entry) {
    return {
      command: entry.command,
      expectedResultingSequence: entry.resultingSequence,
    };
  }
  return { command: entry };
}

/**
 * Pure headless command-log replay driver (#2467 M2.7).
 *
 * Replays a serialized sequence of accepted `GameCommand`s or `AcceptedCommandRecord`s
 * from a starting `GameState` strictly through `dispatchCommand`, returning per-step
 * `commandSequence`, state/RNG hashes, ordered domain events, and the final state
 * without touching DOM, timers, audio, or UI subscribers.
 */
export function replayCommandLog(
  initialState: ReplayGameState,
  entries: readonly (GameCommand | AcceptedCommandRecord)[],
): ReplayCommandLogResult {
  let currentState = initialState;
  const steps: ReplayStepRecord[] = [];
  const allEvents: DomainEvent[] = [];

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    const { command, expectedResultingSequence } = unwrapCommandEntry(entry);
    const wireCommand = structuredClone(command);
    const dispatched = dispatchCommand(currentState, wireCommand);
    if (!dispatched.ok) {
      return {
        ok: false,
        reason: 'command-rejected',
        failedIndex: index,
        command: wireCommand,
        state: currentState,
        rejectionReason: dispatched.reason,
        ...(dispatched.detail !== undefined ? { detail: dispatched.detail } : {}),
      };
    }
    if (
      expectedResultingSequence !== undefined
      && dispatched.commandSequence !== expectedResultingSequence
    ) {
      return {
        ok: false,
        reason: 'sequence-mismatch',
        failedIndex: index,
        command: wireCommand,
        state: dispatched.state,
        detail: `Expected resulting sequence ${expectedResultingSequence}, got ${dispatched.commandSequence}.`,
      };
    }
    currentState = dispatched.state;
    for (const event of dispatched.events) {
      allEvents.push(event);
    }
    steps.push({
      index,
      command: wireCommand,
      commandSequence: dispatched.commandSequence,
      turn: currentState.turn,
      stateHash: canonicalHash(currentState),
      rngHash: canonicalHash(currentState.rngState),
      events: dispatched.events,
      outcome: dispatched.outcome,
    });
  }

  return {
    ok: true,
    state: currentState,
    commandSequence: currentState.commandSequence ?? 0,
    steps,
    events: allEvents,
  };
}
