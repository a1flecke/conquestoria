import type { LoadedSaveEntry, SaveRepository, SaveStore, StoredSaveEntry } from '@/application/ports';
import { sanitizeImportedSave } from '@/engine/persistence/imported-save';
import { normalizeLoadedState, type NormalizedGameState } from '@/engine/persistence/save-state-normalization';

/**
 * Sequences storing and repairing (#2056): the store only reads and writes, the engine only repairs, and this calls one
 * then the other. A state is repaired before it is written, so what is on disk is current, and after it is read, because
 * an older version may have written it.
 */
export function createSaveRepository(store: SaveStore): SaveRepository {
  // A localStorage mirror that cannot be repaired is treated as no save at all, like one that does not parse.
  function repair(stored: Pick<StoredSaveEntry, 'state' | 'fromBackup'>): NormalizedGameState | undefined {
    if (!stored.fromBackup) return normalizeLoadedState(stored.state);
    try {
      return normalizeLoadedState(stored.state);
    } catch {
      console.warn('[save] localStorage fallback parse failed');
      return undefined;
    }
  }

  function loaded(stored: StoredSaveEntry | undefined): LoadedSaveEntry | undefined {
    if (!stored) return undefined;
    const state = repair(stored);
    return state ? { state, source: stored.source } : undefined;
  }

  async function loadMostRecentAutoSaveEntry(): Promise<LoadedSaveEntry | undefined> {
    const stored = await store.loadMostRecentAutoSaveEntry();
    const entry = loaded(stored);
    // Retire the pre-slot autosave only once a newer one has actually loaded: if repair throws, the fallback stays.
    if (entry && entry.source.id !== 'autosave') await store.retireLegacyAutosave();
    return entry;
  }

  async function listSaves(options?: { includeAutoSave?: boolean }) {
    const { saves, legacy } = await store.listSaves(options);
    const state = legacy && repair(legacy);
    return state ? store.withLegacyAutoSave(saves, state) : saves;
  }

  return {
    async autoSave(state) {
      await store.autoSave(normalizeLoadedState(state), state);
    },
    async saveGame(slotId, name, state) {
      await store.saveGame(slotId, name, normalizeLoadedState(state));
    },
    async rewriteLoadedSaveEntry(source, state) {
      await store.rewriteLoadedSaveEntry(source, normalizeLoadedState(structuredClone(state)));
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
      return imported.status === 'success' ? { status: 'success', state: sanitizeImportedSave(imported.state) } : imported;
    },
    readInvariantJournal: () => store.readInvariantJournal(),
    clearInvariantJournal: () => store.clearInvariantJournal(),
    readDiagnosticsJournal: () => store.readDiagnosticsJournal(),
    writeDiagnosticsJournal: entries => store.writeDiagnosticsJournal(entries),
    clearDiagnosticsJournal: () => store.clearDiagnosticsJournal(),
  };
}
