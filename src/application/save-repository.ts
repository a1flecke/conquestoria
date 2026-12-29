import type {
  EmergencyCapsuleWriteResult,
  LoadedSaveEntry,
  SaveRepository,
  SaveStore,
  StoredSaveEntry,
} from '@/application/ports';
import {
  decodeEmergencySaveCapsule,
  encodeEmergencySaveCapsule,
  prepareEmergencyCapsuleContext,
} from '@/engine/persistence/emergency-save-capsule';
import { sanitizeImportedSave } from '@/engine/persistence/imported-save';
import { normalizeLoadedState, type NormalizedGameState } from '@/engine/persistence/save-state-normalization';
import { validateCanonicalGameState } from '@/engine/persistence/validate-canonical-state';

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function isProgressStrictlyNewer(
  candidateTurn: number,
  candidateSeq: number,
  committedTurn: number,
  committedSeq: number,
): boolean {
  return candidateTurn > committedTurn || (candidateTurn === committedTurn && candidateSeq > committedSeq);
}

/**
 * Sequences storing, repairing, and boundary validation (#2056, #2455 M1.1, #2458 M1.4):
 * the store only reads and writes envelopes/strings, the engine repairs and validates
 * canonical state, and this repository sequences them at every persistence boundary.
 */
export function createSaveRepository(store: SaveStore): SaveRepository {
  let reconcileInFlight: Promise<void> | null = null;

  function hydrate(
    state: StoredSaveEntry['state'],
    context: string,
    checkInvariants: boolean = false,
  ): NormalizedGameState {
    return validateCanonicalGameState(normalizeLoadedState(state), { context, checkInvariants });
  }

  // A localStorage mirror that cannot be repaired/validated is treated as no save at all, like one that does not parse.
  function repair(stored: Pick<StoredSaveEntry, 'state' | 'fromBackup'>): NormalizedGameState | undefined {
    if (!stored.fromBackup) return hydrate(stored.state, 'load save');
    try {
      return hydrate(stored.state, 'recover localStorage backup');
    } catch {
      console.warn('[save] localStorage fallback parse failed');
      return undefined;
    }
  }

  function loaded(stored: StoredSaveEntry | undefined): LoadedSaveEntry | undefined {
    if (!stored) return undefined;
    try {
      const state = repair(stored);
      if (state) return { state, source: stored.source };
    } catch (primaryError) {
      if (!stored.recoveryFallback) throw primaryError;
      console.warn(
        `[save] primary autosave ${stored.source.id} failed canonical validation; recovering fallback ${stored.recoveryFallback.source.id}:`,
        primaryError instanceof Error ? primaryError.message : primaryError,
      );
      return loaded(stored.recoveryFallback);
    }
    if (stored.recoveryFallback) {
      return loaded(stored.recoveryFallback);
    }
    return undefined;
  }

  function clearSupersededCapsule(playthroughId: string, committedTurn: number, committedSeq: number): void {
    const raw = store.readEmergencyCapsuleTextSync();
    if (raw === null) return;
    const decoded = decodeEmergencySaveCapsule(raw);
    if (!decoded.ok || decoded.playthroughId !== playthroughId) return;
    if (!isProgressStrictlyNewer(decoded.turn, decoded.commandSequence, committedTurn, committedSeq)) {
      store.clearEmergencyCapsuleTextSync();
    }
  }

  async function reconcileEmergencyCapsuleOnce(): Promise<void> {
    const raw = store.readEmergencyCapsuleTextSync();
    if (raw === null) return;

    const decoded = decodeEmergencySaveCapsule(raw);
    if (!decoded.ok) {
      console.warn(
        `[save] ignoring corrupt/incomplete emergency backup (${decoded.reason.code}): ${decoded.reason.message}`,
      );
      store.recordEmergencyRecoveryNotice({
        kind: 'corrupt-ignored',
        message: 'An incomplete emergency backup was ignored; your last saved turn is intact.',
      });
      store.clearEmergencyCapsuleTextSync();
      return;
    }

    const progress = await store.inspectPlaythroughDurableProgress(decoded.playthroughId);
    if (progress.kind === 'deleted') {
      // Deleted playthrough tombstone: never resurrect.
      store.clearEmergencyCapsuleTextSync();
      return;
    }
    if (progress.kind === 'missing') {
      // Foreign playthrough (no matching campaign in durable storage): cannot win.
      return;
    }

    if (!isProgressStrictlyNewer(decoded.turn, decoded.commandSequence, progress.turn, progress.commandSequence)) {
      // Older or equal capsule cannot win over durable storage.
      store.clearEmergencyCapsuleTextSync();
      return;
    }

    let hydrated: NormalizedGameState;
    try {
      hydrated = hydrate(decoded.state, 'recover emergency backup');
    } catch (error) {
      console.warn(
        '[save] emergency backup failed canonical validation; ignoring:',
        error instanceof Error ? error.message : error,
      );
      store.recordEmergencyRecoveryNotice({
        kind: 'corrupt-ignored',
        playthroughId: decoded.playthroughId,
        turn: decoded.turn,
        message: 'An invalid emergency backup was ignored; your last saved turn is intact.',
      });
      store.clearEmergencyCapsuleTextSync();
      return;
    }

    // Promote via M1.3 A/B generations and clear the capsule ONLY after durable commit succeeds.
    try {
      await store.autoSave(hydrated, decoded.state);
    } catch (error) {
      console.warn(
        '[save] promoting newer emergency backup to IndexedDB failed (retained for retry):',
        error instanceof Error ? error.message : error,
      );
      store.recordEmergencyRecoveryNotice({
        kind: 'promotion-failed',
        playthroughId: decoded.playthroughId,
        turn: hydrated.turn,
        message: `Found newer Turn ${hydrated.turn} emergency backup, but saving it to browser storage failed. Retry after freeing space.`,
      });
      return;
    }

    store.clearEmergencyCapsuleTextSync();
    store.recordEmergencyRecoveryNotice({
      kind: 'recovered',
      playthroughId: decoded.playthroughId,
      turn: hydrated.turn,
      message: `Recovered unsaved Turn ${hydrated.turn} progress from emergency backup.`,
    });
  }

  function reconcileEmergencyCapsuleOnBoot(): Promise<void> {
    if (reconcileInFlight) return reconcileInFlight;
    const run = reconcileEmergencyCapsuleOnce().finally(() => {
      if (reconcileInFlight === run) reconcileInFlight = null;
    });
    reconcileInFlight = run;
    return run;
  }

  function prepareEmergencySaveSync(state: StoredSaveEntry['state']): void {
    try {
      prepareEmergencyCapsuleContext(state);
    } catch {
      // Best-effort pre-warm must never throw during normal gameplay.
    }
  }

  function saveEmergencyCapsuleSync(state: StoredSaveEntry['state']): EmergencyCapsuleWriteResult {
    const startedAt = nowMs();
    const encoded = encodeEmergencySaveCapsule(state);
    if (!encoded.ok) {
      const code = encoded.reason.code === 'size-limit' ? 'size-limit' : 'encode-failed';
      console.warn(`[save] emergency capsule encode failed (${encoded.reason.code}): ${encoded.reason.message}`);
      return {
        ok: false,
        code,
        message: encoded.reason.message,
        latencyMs: nowMs() - startedAt,
      };
    }

    const written = store.writeEmergencyCapsuleTextSync(encoded.capsule);
    if (!written.ok) {
      return {
        ok: false,
        code: written.code,
        message: written.message,
        latencyMs: nowMs() - startedAt,
      };
    }

    return {
      ok: true,
      status: written.status,
      playthroughId: encoded.playthroughId,
      turn: encoded.turn,
      commandSequence: encoded.commandSequence,
      rawEnvelopeChars: encoded.rawEnvelopeChars,
      packedJsonChars: encoded.packedJsonChars,
      encodedChars: encoded.encodedChars,
      utf16Bytes: encoded.utf16Bytes,
      latencyMs: nowMs() - startedAt,
    };
  }

  async function loadMostRecentAutoSaveEntry(): Promise<LoadedSaveEntry | undefined> {
    await reconcileEmergencyCapsuleOnBoot();
    const stored = await store.loadMostRecentAutoSaveEntry();
    const entry = loaded(stored);
    // Retire the pre-slot autosave only once a newer one has actually loaded and validated:
    // if envelope unwrap, migration, or validation throws, the fallback stays untouched.
    if (entry && entry.source.id !== 'autosave') await store.retireLegacyAutosave();
    return entry;
  }

  async function listSaves(options?: { includeAutoSave?: boolean }) {
    if (options?.includeAutoSave) {
      await reconcileEmergencyCapsuleOnBoot();
    }
    const { saves, legacy } = await store.listSaves(options);
    let state: NormalizedGameState | undefined;
    if (legacy) {
      try {
        state = repair(legacy);
      } catch (error) {
        // #2455 (M1.1): a corrupt legacy autosave must never break valid manual slots in the save list.
        console.warn('[save] skipping unrecoverable legacy autosave while listing saves:', error instanceof Error ? error.message : error);
      }
    }
    return state ? store.withLegacyAutoSave(saves, state) : saves;
  }

  return {
    async autoSave(state) {
      const hydrated = hydrate(state, 'autosave');
      await store.autoSave(hydrated, state);
      prepareEmergencySaveSync(hydrated);
      const ptId = hydrated.playthroughId || hydrated.gameId;
      if (ptId) {
        clearSupersededCapsule(ptId, hydrated.turn, hydrated.commandSequence);
      }
    },
    prepareEmergencySaveSync,
    saveEmergencyCapsuleSync,
    consumeEmergencyRecoveryNotice: () => store.consumeEmergencyRecoveryNotice(),
    async saveGame(slotId, name, state) {
      await store.saveGame(slotId, name, hydrate(state, `save slot ${slotId}`));
    },
    async rewriteLoadedSaveEntry(source, state) {
      await store.rewriteLoadedSaveEntry(
        source,
        hydrate(structuredClone(state), `rewrite ${source.kind} ${source.id}`),
      );
    },
    async loadSaveEntry(source) {
      if (source.kind === 'autosave') {
        await reconcileEmergencyCapsuleOnBoot();
      }
      return loaded(await store.loadSaveEntry(source));
    },
    loadMostRecentAutoSaveEntry,
    listSaves,
    listSaveEpics: async () => store.groupSaveEpics(await listSaves({ includeAutoSave: true })),
    async hasAutoSave() {
      await reconcileEmergencyCapsuleOnBoot();
      return store.hasAutoSave();
    },
    async deleteSaveEntry(entryId, kind) {
      await store.deleteSaveEntry(entryId, kind);
      if (kind === 'autosave') {
        const raw = store.readEmergencyCapsuleTextSync();
        if (raw !== null) {
          const decoded = decodeEmergencySaveCapsule(raw);
          if (decoded.ok) {
            const progress = await store.inspectPlaythroughDurableProgress(decoded.playthroughId);
            if (progress.kind === 'deleted') {
              store.clearEmergencyCapsuleTextSync();
            }
          }
        }
      }
    },
    loadSettings: () => store.loadSettings(),
    saveSettings: settings => store.saveSettings(settings),
    async exportMostRecentAutoSaveToFile() {
      let state = (await loadMostRecentAutoSaveEntry())?.state;
      if (!state) {
        const newestManual = (await listSaves({ includeAutoSave: false }))[0];
        if (newestManual) state = loaded(await store.loadGame(newestManual.id))?.state;
      }
      return state ? store.exportSaveFile(state) : { status: 'error', message: 'No save to export.' };
    },
    exportTextFile: (fileName, text) => store.exportTextFile(fileName, text),
    async importSaveFromFile() {
      const imported = await store.importSaveFromFile();
      if (imported.status !== 'success') return imported;
      try {
        const validated = hydrate(sanitizeImportedSave(imported.state), 'imported save file', true);
        return { status: 'success', state: validated };
      } catch (error) {
        return {
          status: 'error',
          message: error instanceof Error ? error.message : 'Invalid save file: canonical validation failed.',
        };
      }
    },
    readInvariantJournal: () => store.readInvariantJournal(),
    clearInvariantJournal: () => store.clearInvariantJournal(),
    readDiagnosticsJournal: () => store.readDiagnosticsJournal(),
    writeDiagnosticsJournal: entries => store.writeDiagnosticsJournal(entries),
    clearDiagnosticsJournal: () => store.clearDiagnosticsJournal(),
  };
}
