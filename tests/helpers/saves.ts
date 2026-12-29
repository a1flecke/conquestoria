// Storage as the game uses it: `src/application/save-repository.ts` over the real store, under the store's function names.
// Explicit exports below replace the store's unrepaired ones of the same name.
import { createSaveRepository } from '@/application/save-repository';
import { createSaveStore } from '@/adapters/storage/save-file-transfer';
import { createDbClient } from '@/adapters/storage/db';
import { createSaveManager, EMERGENCY_AUTOSAVE_KEY } from '@/adapters/storage/save-manager';
import type { EmergencyCapsuleStorage } from '@/adapters/storage/emergency-capsule-store';
import type { SaveFileAdapter } from '@/application/ports';

const noopFileAdapter = async (): Promise<SaveFileAdapter> => ({
  exportText: async () => ({ status: 'cancelled' as const }),
  importText: async () => ({ status: 'cancelled' as const }),
});

const saves = createSaveRepository(createSaveStore(noopFileAdapter));

export const {
  autoSave,
  saveGame,
  rewriteLoadedSaveEntry,
  loadSaveEntry,
  loadMostRecentAutoSaveEntry,
  listSaves,
  listSaveEpics,
} = saves;

export async function loadGame(slotId: string) {
  const kind = slotId === 'autosave' || slotId.startsWith('autosave:') ? 'autosave' : 'manual';
  return (await saves.loadSaveEntry({ id: slotId, kind }))?.state;
}

export async function loadMostRecentAutoSave() {
  return (await saves.loadMostRecentAutoSaveEntry())?.state;
}

export function createIsolatedSaves(options: {
  readonly indexedDB: IDBFactory;
  readonly localStorage?: EmergencyCapsuleStorage | null;
  readonly getLocalStorage?: () => EmergencyCapsuleStorage | null;
}) {
  const db = createDbClient({ indexedDB: options.indexedDB });
  const getLocalStorage = options.getLocalStorage
    ?? (options.localStorage !== undefined ? () => options.localStorage ?? null : undefined);
  const manager = createSaveManager({ db, getLocalStorage });
  const repository = createSaveRepository(createSaveStore(noopFileAdapter, { manager }));
  return {
    EMERGENCY_AUTOSAVE_KEY,
    autoSave: repository.autoSave,
    saveGame: repository.saveGame,
    saveEmergencyCapsuleSync: repository.saveEmergencyCapsuleSync,
    prepareEmergencySaveSync: repository.prepareEmergencySaveSync,
    consumeEmergencyRecoveryNotice: repository.consumeEmergencyRecoveryNotice,
    rewriteLoadedSaveEntry: repository.rewriteLoadedSaveEntry,
    loadSaveEntry: repository.loadSaveEntry,
    loadMostRecentAutoSaveEntry: repository.loadMostRecentAutoSaveEntry,
    listSaves: repository.listSaves,
    listSaveEpics: repository.listSaveEpics,
    hasAutoSave: repository.hasAutoSave,
    deleteSaveEntry: repository.deleteSaveEntry,
    loadSettings: repository.loadSettings,
    saveSettings: repository.saveSettings,
    readInvariantJournal: repository.readInvariantJournal,
    clearInvariantJournal: repository.clearInvariantJournal,
    readDiagnosticsJournal: repository.readDiagnosticsJournal,
    writeDiagnosticsJournal: repository.writeDiagnosticsJournal,
    clearDiagnosticsJournal: repository.clearDiagnosticsJournal,
    renameSave: manager.renameSave,
    readEmergencyCapsuleTextSync: manager.readEmergencyCapsuleTextSync,
    clearEmergencyCapsuleTextSync: manager.clearEmergencyCapsuleTextSync,
    loadGame: async (slotId: string) => {
      const kind = slotId === 'autosave' || slotId.startsWith('autosave:') ? 'autosave' : 'manual';
      return (await repository.loadSaveEntry({ id: slotId, kind }))?.state;
    },
    loadMostRecentAutoSave: async () => (await repository.loadMostRecentAutoSaveEntry())?.state,
    loadAutoSave: async () => (await repository.loadMostRecentAutoSaveEntry())?.state,
    createRepositoryWithFileAdapter: (getFileAdapter: () => Promise<SaveFileAdapter>) =>
      createSaveRepository(createSaveStore(getFileAdapter, { manager })),
  };
}
