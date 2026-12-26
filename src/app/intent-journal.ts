/**
 * #1998: Rolling per-round player intent journal for deterministic bug-report replay.
 *
 * Keeps the last `K` rounds (default 5) of base-round state snapshots plus every recorded
 * player intent in deterministic sequence order, so `save(N - K) + intents` can reproduce
 * a failure without persisting extra data into normal game saves.
 */
import type { HexCoord } from '@/kernel/hex';

/** Narrow structural view of a serialized GameState; avoids importing the core/types barrel (#1361). */
export interface IntentJournalStateSnapshot {
  readonly turn: number;
  readonly currentPlayer: string;
}

const DEFAULT_INTENT_JOURNAL_ROUNDS = 5;

type RecordedIntentPayload =
  | {
      readonly kind: 'unit-move';
      readonly unitId: string;
      readonly to: HexCoord;
      readonly foreignCityEntryId?: string;
    }
  | {
      readonly kind: 'enqueue-production';
      readonly cityId: string;
      readonly itemId: string;
    }
  | {
      readonly kind: 'set-research';
      readonly civId: string;
      readonly techId: string;
    }
  | {
      readonly kind: 'end-turn';
    };

export type RecordedIntent = RecordedIntentPayload & {
  readonly seq: number;
  readonly turn: number;
  readonly actingCivId: string;
};

export interface DiagnosticsReplayWindow<TState extends IntentJournalStateSnapshot = IntentJournalStateSnapshot> {
  readonly schemaVersion: 1;
  readonly baseTurn: number;
  readonly maxRounds: number;
  readonly baseState: TState;
  readonly intents: readonly RecordedIntent[];
}

interface RoundBucket<TState extends IntentJournalStateSnapshot> {
  readonly turn: number;
  readonly baseState: TState;
  readonly intents: RecordedIntent[];
}

export interface IntentJournal<TState extends IntentJournalStateSnapshot = IntentJournalStateSnapshot> {
  captureRoundBase(state: TState): void;
  recordIntent(
    state: Pick<IntentJournalStateSnapshot, 'turn' | 'currentPlayer'>,
    payload: RecordedIntentPayload,
  ): RecordedIntent;
  reset(initialState?: TState): void;
  exportReplayWindow(): DiagnosticsReplayWindow<TState> | null;
  getRoundCount(): number;
}

export function createIntentJournal<TState extends IntentJournalStateSnapshot = IntentJournalStateSnapshot>(
  options?: { readonly maxRounds?: number },
): IntentJournal<TState> {
  const maxRounds = Math.max(1, Math.floor(options?.maxRounds ?? DEFAULT_INTENT_JOURNAL_ROUNDS));
  let buckets: RoundBucket<TState>[] = [];
  let nextSeq = 1;

  function trimToWindow(): void {
    if (buckets.length > maxRounds) {
      buckets = buckets.slice(-maxRounds);
    }
  }

  function captureRoundBase(state: TState): void {
    const latest = buckets[buckets.length - 1];
    if (latest && state.turn < latest.turn) {
      buckets = [];
      nextSeq = 1;
    } else if (latest && latest.turn === state.turn && latest.intents.length === 0) {
      return;
    }
    buckets.push({
      turn: state.turn,
      baseState: structuredClone(state),
      intents: [],
    });
    trimToWindow();
  }

  function recordIntent(
    state: Pick<IntentJournalStateSnapshot, 'turn' | 'currentPlayer'>,
    payload: RecordedIntentPayload,
  ): RecordedIntent {
    const entry: RecordedIntent = {
      ...payload,
      seq: nextSeq++,
      turn: state.turn,
      actingCivId: state.currentPlayer,
    };
    const latest = buckets[buckets.length - 1];
    if (latest) {
      latest.intents.push(entry);
    }
    return entry;
  }

  function reset(initialState?: TState): void {
    buckets = [];
    nextSeq = 1;
    if (initialState) {
      captureRoundBase(initialState);
    }
  }

  function exportReplayWindow(): DiagnosticsReplayWindow<TState> | null {
    const oldest = buckets[0];
    if (!oldest) return null;
    const intents: RecordedIntent[] = [];
    for (const bucket of buckets) {
      for (const intent of bucket.intents) {
        intents.push(intent);
      }
    }
    return {
      schemaVersion: 1,
      baseTurn: oldest.turn,
      maxRounds,
      baseState: structuredClone(oldest.baseState),
      intents,
    };
  }

  return {
    captureRoundBase,
    recordIntent,
    reset,
    exportReplayWindow,
    getRoundCount: () => buckets.length,
  };
}
