import type { LoadedSaveEntry, SaveRepository } from '@/application/ports';
import * as saveManager from '@/adapters/storage/save-manager';

// A pass-through to the (usually mocked) store functions, without repair: for controller tests. Tests of real save
// behaviour use `./saves`, which composes the store the way the game does.
export function createModuleBackedSaveRepository(): SaveRepository {
  return {
    autoSave: state => saveManager.autoSave(state, state),
    saveGame: (slotId, name, state) => saveManager.saveGame(slotId, name, state),
    loadSaveEntry: source => saveManager.loadSaveEntry(source) as Promise<LoadedSaveEntry | undefined>,
    loadMostRecentAutoSaveEntry: () => saveManager.loadMostRecentAutoSaveEntry() as Promise<LoadedSaveEntry | undefined>,
    rewriteLoadedSaveEntry: (source, state) => saveManager.rewriteLoadedSaveEntry(source, state),
    hasAutoSave: () => saveManager.hasAutoSave(),
    listSaves: async options => (await saveManager.listSaves(options)).saves,
    listSaveEpics: async () => saveManager.groupSaveEpics((await saveManager.listSaves({ includeAutoSave: true })).saves),
    deleteSaveEntry: (entryId, kind) => saveManager.deleteSaveEntry(entryId, kind),
    loadSettings: () => saveManager.loadSettings(),
    saveSettings: settings => saveManager.saveSettings(settings),
    exportMostRecentAutoSaveToFile: async () => ({ status: 'cancelled' }),
    exportTextFile: async () => ({ status: 'cancelled' }),
    importSaveFromFile: async () => ({ status: 'cancelled' }),
    readInvariantJournal: () => saveManager.readInvariantJournal(),
    clearInvariantJournal: () => saveManager.clearInvariantJournal(),
    readDiagnosticsJournal: () => saveManager.readDiagnosticsJournal(),
    writeDiagnosticsJournal: entries => saveManager.writeDiagnosticsJournal(entries),
    clearDiagnosticsJournal: () => saveManager.clearDiagnosticsJournal(),
  };
}
