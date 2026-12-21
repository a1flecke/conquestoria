/**
 * #1998: Rolling per-round player intent journal for deterministic bug-report replay.
 *
 * Keeps the last `K` rounds (default 5) of base-round state snapshots plus every recorded
 * player intent in deterministic sequence order, so `save(N - K) + intents` can reproduce
 * a failure without persisting extra data into normal game saves.
 */
import type { HexCoord } from '@/core/types/hex';
import type { GameState } from '@/core/types';

export const DEFAULT_INTENT_JOURNAL_ROUNDS = 5;

export type RecordedIntentPayload =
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

export interface DiagnosticsReplayWindow {
  readonly schemaVersion: 1;
  readonly baseTurn: number;
  readonly maxRounds: number;
  readonly baseState: GameState;
  readonly intents: readonly RecordedIntent[];
}

interface RoundBucket {
  readonly turn: number;
  readonly baseState: GameState;
  readonly intents: RecordedIntent[];
}

export interface IntentJournal {
  captureRoundBase(state: GameState): void;
  recordIntent(
    state: Pick<GameState, 'turn' | 'currentPlayer'>,
    payload: RecordedIntentPayload,
  ): RecordedIntent;
  reset(initialState?: GameState): void;
  exportReplayWindow(): DiagnosticsReplayWindow | null;
  getRoundCount(): number;
}

export function createIntentJournal(options?: { readonly maxRounds?: number }): IntentJournal {
  const maxRounds = Math.max(1, Math.floor(options?.maxRounds ?? DEFAULT_INTENT_JOURNAL_ROUNDS));
  let buckets: RoundBucket[] = [];
  let nextSeq = 1;

  function trimToWindow(): void {
    if (buckets.length > maxRounds) {
      buckets = buckets.slice(-maxRounds);
    }
  }

  function captureRoundBase(state: GameState): void {
    const latest = buckets[buckets.length - 1];
    if (latest && latest.turn === state.turn && latest.intents.length === 0) {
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
    state: Pick<GameState, 'turn' | 'currentPlayer'>,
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

  function reset(initialState?: GameState): void {
    buckets = [];
    nextSeq = 1;
    if (initialState) {
      captureRoundBase(initialState);
    }
  }

  function exportReplayWindow(): DiagnosticsReplayWindow | null {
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
