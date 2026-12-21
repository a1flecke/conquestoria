import type { SaveRepository } from '@/app/ports';
import * as saveManager from '@/storage/save-manager';

export function createModuleBackedSaveRepository(): SaveRepository {
  return {
    autoSave: state => saveManager.autoSave(state),
    saveGame: (slotId, name, state) => saveManager.saveGame(slotId, name, state),
    loadSaveEntry: source => saveManager.loadSaveEntry(source),
    loadMostRecentAutoSaveEntry: () => saveManager.loadMostRecentAutoSaveEntry(),
    rewriteLoadedSaveEntry: (source, state) => saveManager.rewriteLoadedSaveEntry(source, state),
    hasAutoSave: () => saveManager.hasAutoSave(),
    listSaves: options => saveManager.listSaves(options),
    listSaveEpics: () => saveManager.listSaveEpics(),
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
