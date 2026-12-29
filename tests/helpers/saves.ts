// Storage as the game uses it: `src/application/save-repository.ts` over the real store, under the store's function names.
// Explicit exports below replace the store's unrepaired ones of the same name.
import { createSaveRepository } from '@/application/save-repository';
import { createSaveStore } from '@/adapters/storage/save-file-transfer';

// Listed one by one so an export nothing uses still shows up as unused.
export {
  clearDiagnosticsJournal, clearEmergencyCapsuleTextSync, clearInvariantJournal, deleteAutoSave, deleteGame, deleteSaveEntry,
  EMERGENCY_AUTOSAVE_KEY, groupSaveEpics, hasAutoSave, INVARIANT_JOURNAL_LIMIT, loadSettings, LOCALSTORAGE_BACKUP_MAX_CHARS,
  readDiagnosticsJournal, readEmergencyCapsuleTextSync, readInvariantJournal, recordAutosaveInvariantViolations, renameSave,
  saveSettings, writeDiagnosticsJournal,
} from '@/adapters/storage/save-manager';

const saves = createSaveRepository(createSaveStore(async () => ({
  exportText: async () => ({ status: 'cancelled' as const }),
  importText: async () => ({ status: 'cancelled' as const }),
})));

export const {
  autoSave,
  consumeEmergencyRecoveryNotice,
  saveGame,
  saveEmergencyCapsuleSync,
  prepareEmergencySaveSync,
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

export async function loadAutoSave() {
  return loadMostRecentAutoSave();
}
