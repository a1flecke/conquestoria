import type { LoadedSaveEntry, SaveRepository, SaveStore, StoredSaveEntry } from '@/application/ports';
import { sanitizeImportedSave } from '@/engine/persistence/imported-save';
import { normalizeLoadedState, type NormalizedGameState } from '@/engine/persistence/save-state-normalization';
import { validateCanonicalGameState } from '@/engine/persistence/validate-canonical-state';

/**
 * Sequences storing, repairing, and boundary validation (#2056, #2455 M1.1):
 * the store only reads and writes envelopes, the engine repairs and validates
 * canonical state, and this repository sequences them at every persistence boundary.
 */
export function createSaveRepository(store: SaveStore): SaveRepository {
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

  async function loadMostRecentAutoSaveEntry(): Promise<LoadedSaveEntry | undefined> {
    const stored = await store.loadMostRecentAutoSaveEntry();
    const entry = loaded(stored);
    // Retire the pre-slot autosave only once a newer one has actually loaded and validated:
    // if envelope unwrap, migration, or validation throws, the fallback stays untouched.
    if (entry && entry.source.id !== 'autosave') await store.retireLegacyAutosave();
    return entry;
  }

  async function listSaves(options?: { includeAutoSave?: boolean }) {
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
      await store.autoSave(hydrate(state, 'autosave'), state);
    },
    async saveGame(slotId, name, state) {
      await store.saveGame(slotId, name, hydrate(state, `save slot ${slotId}`));
    },
    async rewriteLoadedSaveEntry(source, state) {
      await store.rewriteLoadedSaveEntry(
        source,
        hydrate(structuredClone(state), `rewrite ${source.kind} ${source.id}`),
      );
    },
    loadSaveEntry: async source => loaded(await store.loadSaveEntry(source)),
    loadMostRecentAutoSaveEntry,
    listSaves,
    listSaveEpics: async () => store.groupSaveEpics(await listSaves({ includeAutoSave: true })),
    hasAutoSave: () => store.hasAutoSave(),
    deleteSaveEntry: (entryId, kind) => store.deleteSaveEntry(entryId, kind),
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
