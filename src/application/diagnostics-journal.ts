/**
 * #1997: Local-only diagnostics journal and exportable bug-report bundle.
 *
 * Records uncaught errors, unhandled rejections, caught-and-shown UI/controller failures,
 * save failures, and production `invariant()` violations into a bounded ring buffer
 * persisted in IndexedDB (via the injected storage port).
 *
 * Privacy posture (matching `docs/playtest-recorder.md`):
 * - Local only: never makes network requests and never leaves the device unless the
 *   player explicitly clicks "Export diagnostics" in the pause menu.
 * - Never records player-identifying names (civilization, city, player, or save names)
 *   in journal entries; only technical error metadata, context tags, build ID, turn,
 *   and campaign seed (`gameId`).
 */
import type {
  DiagnosticsEventKind,
  DiagnosticsJournalEntry,
  InvariantJournalRecord,
} from '@/application/ports';
import type { DiagnosticsReplayWindow } from '@/application/intent-journal';
import { isNonNegativeInteger } from '@/kernel/guards';

/** Narrow structural view of a serialized save snapshot; avoids importing the core/types barrel. */
export interface DiagnosticsSaveSnapshot {
  readonly gameId?: string;
  readonly turn?: number;
}

export type { DiagnosticsEventKind, DiagnosticsJournalEntry };

const DIAGNOSTICS_JOURNAL_LIMIT = 100;
const MAX_CONTEXT_LENGTH = 96;
const MAX_ERROR_NAME_LENGTH = 64;
const MAX_MESSAGE_LENGTH = 240;
const MAX_BUILD_ID_LENGTH = 64;
const MAX_SEED_LENGTH = 64;

const VALID_KINDS: ReadonlySet<string> = new Set<DiagnosticsEventKind>([
  'uncaught-error',
  'unhandled-rejection',
  'handled-failure',
  'invariant-violation',
  'save-failure',
]);

const BUNDLE_NOTE =
  'Local only. Never uploaded. Contains the local diagnostics journal, save-health checks, build ID, seed, and current save snapshot for bug reports.';

export interface DiagnosticsStoragePort {
  read(): Promise<readonly DiagnosticsJournalEntry[]>;
  write(entries: readonly DiagnosticsJournalEntry[]): Promise<void>;
  clear(): Promise<void>;
}

export interface DiagnosticsContextSnapshot {
  readonly seed?: string;
  readonly turn?: number;
}

export interface DiagnosticsEventTarget {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface DiagnosticsBundle {
  readonly schema: 'conquestoria-diagnostics-bundle';
  readonly schemaVersion: 1;
  readonly note: string;
  readonly exportedAt: string;
  readonly buildId: string;
  readonly seed: string | null;
  readonly turn: number | null;
  readonly entries: readonly DiagnosticsJournalEntry[];
  readonly invariantJournal: readonly InvariantJournalRecord[];
  readonly save: DiagnosticsSaveSnapshot | null;
  readonly replayWindow?: DiagnosticsReplayWindow | null;
}

export interface DiagnosticsJournalDeps {
  readonly buildId: string;
  readonly storage?: DiagnosticsStoragePort;
  readonly getContext?: () => DiagnosticsContextSnapshot | undefined;
  readonly maxEntries?: number;
  readonly clock?: () => number;
}

export interface DiagnosticsJournal {
  hydrate(): Promise<void>;
  record(kind: DiagnosticsEventKind, context: string, error?: unknown): DiagnosticsJournalEntry;
  getEntries(): readonly DiagnosticsJournalEntry[];
  clear(): Promise<void>;
  flush(): Promise<void>;
  installGlobalListeners(target: DiagnosticsEventTarget): () => void;
  buildBundle(options?: {
    readonly save?: DiagnosticsSaveSnapshot | null;
    readonly invariantJournal?: readonly InvariantJournalRecord[];
    readonly replayWindow?: DiagnosticsReplayWindow | null;
  }): DiagnosticsBundle;
  exportBundleText(options?: {
    readonly save?: DiagnosticsSaveSnapshot | null;
    readonly invariantJournal?: readonly InvariantJournalRecord[];
    readonly replayWindow?: DiagnosticsReplayWindow | null;
  }): string;
}

/** Strips control characters, collapses whitespace, and caps length for safe local storage. */
export function sanitizeDiagnosticsText(raw: string, maxLength: number): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 1))}…`;
}

function extractErrorDetails(error: unknown): { errorName: string; message: string } {
  if (error instanceof Error) {
    return {
      errorName: sanitizeDiagnosticsText(error.name || 'Error', MAX_ERROR_NAME_LENGTH) || 'Error',
      message: sanitizeDiagnosticsText(error.message || error.name || 'Unknown error', MAX_MESSAGE_LENGTH),
    };
  }
  if (typeof error === 'string') {
    return {
      errorName: 'Error',
      message: sanitizeDiagnosticsText(error, MAX_MESSAGE_LENGTH) || 'Unknown error',
    };
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as { readonly name?: unknown; readonly message?: unknown };
    const name = typeof record.name === 'string' && record.name.trim() ? record.name : 'Error';
    const message = typeof record.message === 'string' && record.message.trim()
      ? record.message
      : name;
    return {
      errorName: sanitizeDiagnosticsText(name, MAX_ERROR_NAME_LENGTH) || 'Error',
      message: sanitizeDiagnosticsText(message, MAX_MESSAGE_LENGTH) || 'Unknown error',
    };
  }
  if (error === undefined || error === null) {
    return { errorName: 'Error', message: 'Unknown error' };
  }
  return {
    errorName: typeof error,
    message: sanitizeDiagnosticsText(String(error), MAX_MESSAGE_LENGTH) || 'Unknown error',
  };
}

/**
 * Reconstructs one stored entry from its documented whitelist of fields, dropping malformed
 * records or any unexpected extra properties from older/hand-edited storage.
 */
export function normalizeDiagnosticsEntry(value: unknown): DiagnosticsJournalEntry | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!isNonNegativeInteger(raw.seq) || !isNonNegativeInteger(raw.recordedAt)) return null;
  if (typeof raw.kind !== 'string' || !VALID_KINDS.has(raw.kind)) return null;
  if (typeof raw.context !== 'string' || typeof raw.errorName !== 'string' || typeof raw.message !== 'string') {
    return null;
  }
  const entry: {
    seq: number;
    recordedAt: number;
    kind: DiagnosticsEventKind;
    context: string;
    errorName: string;
    message: string;
    turn?: number;
    buildId?: string;
    seed?: string;
  } = {
    seq: raw.seq,
    recordedAt: raw.recordedAt,
    kind: raw.kind as DiagnosticsEventKind,
    context: sanitizeDiagnosticsText(raw.context, MAX_CONTEXT_LENGTH) || 'unknown',
    errorName: sanitizeDiagnosticsText(raw.errorName, MAX_ERROR_NAME_LENGTH) || 'Error',
    message: sanitizeDiagnosticsText(raw.message, MAX_MESSAGE_LENGTH) || 'Unknown error',
  };
  if (isNonNegativeInteger(raw.turn)) entry.turn = raw.turn;
  if (typeof raw.buildId === 'string' && raw.buildId.trim()) {
    entry.buildId = sanitizeDiagnosticsText(raw.buildId, MAX_BUILD_ID_LENGTH);
  }
  if (typeof raw.seed === 'string' && raw.seed.trim()) {
    entry.seed = sanitizeDiagnosticsText(raw.seed, MAX_SEED_LENGTH);
  }
  return entry;
}

export function createDiagnosticsJournal(deps: DiagnosticsJournalDeps): DiagnosticsJournal {
  const maxEntries = Math.max(1, deps.maxEntries ?? DIAGNOSTICS_JOURNAL_LIMIT);
  const clock = deps.clock ?? (() => Date.now());
  const buildId = sanitizeDiagnosticsText(deps.buildId, MAX_BUILD_ID_LENGTH) || 'unknown';

  let entries: DiagnosticsJournalEntry[] = [];
  let nextSeq = 1;
  let persistChain: Promise<void> = Promise.resolve();

  function enqueuePersist(): void {
    const storage = deps.storage;
    if (!storage) return;
    const generationAtEnqueue = clearGeneration;
    const snapshot = [...entries];
    persistChain = persistChain
      .then(() => {
        if (generationAtEnqueue !== clearGeneration) return;
        return storage.write(snapshot);
      })
      .catch(() => {
        // Diagnostics persistence is best-effort and must never crash gameplay or recurse.
      });
  }

  let clearGeneration = 0;
  let hydrateInFlight: Promise<void> | null = null;
  let hydrated = false;

  async function hydrate(): Promise<void> {
    const storage = deps.storage;
    if (!storage || hydrated) return;
    if (hydrateInFlight) return hydrateInFlight;
    const generationAtStart = clearGeneration;
    const run = (async () => {
      try {
        const stored = await storage.read();
        if (generationAtStart !== clearGeneration) return;
        hydrated = true;
        const validStored: DiagnosticsJournalEntry[] = [];
        for (const item of stored) {
          const normalized = normalizeDiagnosticsEntry(item);
          if (normalized) validStored.push(normalized);
        }
        if (validStored.length === 0) {
          if (entries.length > 0) enqueuePersist();
          return;
        }
        const maxStoredSeq = validStored.reduce((max, item) => Math.max(max, item.seq), 0);
        // Re-number any in-memory entries recorded before hydration finished so seq stays monotonic.
        const rebasedInMemory = entries.map((item, index) => ({
          ...item,
          seq: maxStoredSeq + index + 1,
        }));
        nextSeq = maxStoredSeq + rebasedInMemory.length + 1;
        entries = [...validStored, ...rebasedInMemory].slice(-maxEntries);
        if (rebasedInMemory.length > 0) {
          enqueuePersist();
        }
      } catch {
        // Storage unavailable (e.g. private browsing / blocked IDB); keep in-memory ring buffer.
        if (generationAtStart === clearGeneration && entries.length > 0) {
          enqueuePersist();
        }
      } finally {
        if (generationAtStart === clearGeneration) {
          hydrateInFlight = null;
        }
      }
    })();
    hydrateInFlight = run;
    return run;
  }

  function record(kind: DiagnosticsEventKind, context: string, error?: unknown): DiagnosticsJournalEntry {
    const details = extractErrorDetails(error);
    let snapshot: DiagnosticsContextSnapshot | undefined;
    try {
      snapshot = deps.getContext?.();
    } catch {
      snapshot = undefined;
    }
    const entry: {
      seq: number;
      recordedAt: number;
      kind: DiagnosticsEventKind;
      context: string;
      errorName: string;
      message: string;
      turn?: number;
      buildId: string;
      seed?: string;
    } = {
      seq: nextSeq++,
      recordedAt: Math.max(0, Math.floor(clock())),
      kind,
      context: sanitizeDiagnosticsText(context, MAX_CONTEXT_LENGTH) || 'unknown',
      errorName: details.errorName,
      message: details.message,
      buildId,
    };
    if (snapshot?.turn !== undefined && isNonNegativeInteger(snapshot.turn)) {
      entry.turn = snapshot.turn;
    }
    if (typeof snapshot?.seed === 'string' && snapshot.seed.trim()) {
      entry.seed = sanitizeDiagnosticsText(snapshot.seed, MAX_SEED_LENGTH);
    }

    entries = [...entries, entry].slice(-maxEntries);
    if (!hydrateInFlight) {
      enqueuePersist();
    }
    return entry;
  }

  function installGlobalListeners(target: DiagnosticsEventTarget): () => void {
    const onError = (event: unknown): void => {
      const errorEvent = typeof event === 'object' && event !== null
        ? (event as { readonly error?: unknown; readonly message?: unknown; readonly filename?: unknown })
        : undefined;
      const payload = errorEvent?.error ?? (typeof errorEvent?.message === 'string' ? new Error(errorEvent.message) : event);
      record('uncaught-error', 'window:error', payload);
    };

    const onUnhandledRejection = (event: unknown): void => {
      const rejectionEvent = typeof event === 'object' && event !== null
        ? (event as { readonly reason?: unknown })
        : undefined;
      const reason = rejectionEvent && 'reason' in rejectionEvent ? rejectionEvent.reason : event;
      record('unhandled-rejection', 'window:unhandledrejection', reason);
    };

    target.addEventListener('error', onError);
    target.addEventListener('unhandledrejection', onUnhandledRejection);
    return () => {
      target.removeEventListener('error', onError);
      target.removeEventListener('unhandledrejection', onUnhandledRejection);
    };
  }

  function buildBundle(options?: {
    readonly save?: DiagnosticsSaveSnapshot | null;
    readonly invariantJournal?: readonly InvariantJournalRecord[];
    readonly replayWindow?: DiagnosticsReplayWindow | null;
  }): DiagnosticsBundle {
    let snapshot: DiagnosticsContextSnapshot | undefined;
    try {
      snapshot = deps.getContext?.();
    } catch {
      snapshot = undefined;
    }
    const save = options?.save ?? null;
    const seed = snapshot?.seed ?? save?.gameId ?? null;
    const turn = snapshot?.turn ?? save?.turn ?? null;
    return {
      schema: 'conquestoria-diagnostics-bundle',
      schemaVersion: 1,
      note: BUNDLE_NOTE,
      exportedAt: new Date(clock()).toISOString(),
      buildId,
      seed: seed ? sanitizeDiagnosticsText(seed, MAX_SEED_LENGTH) : null,
      turn: turn !== null && isNonNegativeInteger(turn) ? turn : null,
      entries: [...entries],
      invariantJournal: options?.invariantJournal ? [...options.invariantJournal] : [],
      save,
      ...(options?.replayWindow !== undefined ? { replayWindow: options.replayWindow } : {}),
    };
  }

  function exportBundleText(options?: {
    readonly save?: DiagnosticsSaveSnapshot | null;
    readonly invariantJournal?: readonly InvariantJournalRecord[];
    readonly replayWindow?: DiagnosticsReplayWindow | null;
  }): string {
    return `${JSON.stringify(buildBundle(options), null, 2)}\n`;
  }

  async function clear(): Promise<void> {
    clearGeneration += 1;
    hydrateInFlight = null;
    hydrated = true;
    entries = [];
    const storage = deps.storage;
    if (!storage) return;
    persistChain = persistChain
      .then(() => storage.clear())
      .catch(() => {});
    await persistChain;
  }

  async function flush(): Promise<void> {
    await persistChain;
  }

  return {
    hydrate,
    record,
    getEntries: () => [...entries],
    clear,
    flush,
    installGlobalListeners,
    buildBundle,
    exportBundleText,
  };
}

// --- Process-wide canonical helper for UI / controller catch blocks ---

let activeDiagnosticsJournal: DiagnosticsJournal | null = null;

/** Registers the live app's diagnostics journal (called once by `createAppComposition`, or in tests). */
export function setActiveDiagnosticsJournal(journal: DiagnosticsJournal | null): void {
  activeDiagnosticsJournal = journal;
}

/**
 * Canonical helper for caught-and-shown failures across UI panels and controllers (#1997).
 * Safe no-op when no journal is installed (e.g. isolated unit tests).
 */
export function reportHandledFailure(
  error: unknown,
  context: string,
  kind: 'handled-failure' | 'save-failure' = 'handled-failure',
): void {
  activeDiagnosticsJournal?.record(kind, context, error);
}
