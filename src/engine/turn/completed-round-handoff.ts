import type { EventBus } from '@/kernel/event-bus';
import type { CompletedRoundResult } from '@/engine/turn/completed-round-orchestrator';
import type { GameState } from '@/core/types';

type CompletedRoundHandoffResult =
  | { status: 'ready'; state: GameState }
  | { status: 'simulation-failed'; state: GameState; error: unknown }
  | { status: 'persistence-failed'; state: GameState; error: unknown };

export interface CompletedRoundHandoffTransactionOptions {
  initialState: GameState;
  runCompletedRound: (state: GameState) => CompletedRoundResult;
  prepareCompletedState: (state: GameState) => GameState;
  eventTarget: EventBus;
  adoptState: (state: GameState) => void;
  persistState: (state: GameState) => Promise<void>;
  onCommitErrors?: (errors: readonly unknown[]) => void;
}

export interface CompletedRoundHandoffTransaction {
  runCompletedRoundSimulation(): Promise<CompletedRoundHandoffResult>;
  persistCompletedRoundHandoff(): Promise<CompletedRoundHandoffResult>;
}

export function createCompletedRoundHandoffTransaction(
  options: CompletedRoundHandoffTransactionOptions,
): CompletedRoundHandoffTransaction {
  type HandoffTransactionState =
    | { readonly kind: 'idle' }
    | { readonly kind: 'simulated-unsaved'; readonly state: GameState }
    | {
        readonly kind: 'persisting';
        readonly state: GameState;
        readonly promise: Promise<CompletedRoundHandoffResult>;
      }
    | { readonly kind: 'persisted'; readonly state: GameState };

  let txState: HandoffTransactionState = { kind: 'idle' };

  const persistCompletedRoundHandoff = async (): Promise<CompletedRoundHandoffResult> => {
    if (txState.kind === 'idle') {
      return {
        status: 'simulation-failed',
        state: options.initialState,
        error: new Error('Completed-round simulation has not succeeded.'),
      };
    }
    if (txState.kind === 'persisted') {
      return { status: 'ready', state: txState.state };
    }
    if (txState.kind === 'persisting') {
      return txState.promise;
    }

    const completedState = txState.state;
    let persistPromise: Promise<void>;
    try {
      persistPromise = options.persistState(completedState);
    } catch (error) {
      txState = { kind: 'simulated-unsaved', state: completedState };
      return { status: 'persistence-failed', state: completedState, error };
    }
    const run = persistPromise.then(
      (): CompletedRoundHandoffResult => {
        txState = { kind: 'persisted', state: completedState };
        return { status: 'ready', state: completedState };
      },
      (error: unknown): CompletedRoundHandoffResult => {
        txState = { kind: 'simulated-unsaved', state: completedState };
        return { status: 'persistence-failed', state: completedState, error };
      },
    );
    txState = { kind: 'persisting', state: completedState, promise: run };
    return run;
  };

  const runCompletedRoundSimulation = async (): Promise<CompletedRoundHandoffResult> => {
    if (txState.kind !== 'idle') return persistCompletedRoundHandoff();

    const result = options.runCompletedRound(options.initialState);
    if (!result.ok) {
      return {
        status: 'simulation-failed',
        state: options.initialState,
        error: result.error,
      };
    }

    const completedState = options.prepareCompletedState(result.state);
    txState = { kind: 'simulated-unsaved', state: completedState };
    options.adoptState(completedState);
    const commitErrors = result.events.commitTo(options.eventTarget);
    options.onCommitErrors?.(commitErrors);
    return persistCompletedRoundHandoff();
  };

  return {
    runCompletedRoundSimulation,
    persistCompletedRoundHandoff,
  };
}
