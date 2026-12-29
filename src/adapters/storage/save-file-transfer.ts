import type { GameState } from '@/core/types';
import type { SaveFileAdapter, SaveFileExportOutcome, SaveFileReadResult, SaveStore } from '@/application/ports';
import {
  autoSave,
  clearDiagnosticsJournal,
  clearEmergencyCapsuleTextSync,
  clearInvariantJournal,
  consumeEmergencyRecoveryNotice,
  createSaveManager,
  deleteSaveEntry,
  groupSaveEpics,
  hasAutoSave,
  inspectPlaythroughDurableProgress,
  listSaves,
  loadGame,
  loadMostRecentAutoSaveEntry,
  loadSaveEntry,
  loadSettings,
  readDiagnosticsJournal,
  readEmergencyCapsuleTextSync,
  readInvariantJournal,
  recordEmergencyRecoveryNotice,
  retireLegacyAutosaveIfRealAutosavesExist,
  rewriteLoadedSaveEntry,
  saveGame,
  saveSettings,
  withLegacyAutoSave,
  writeDiagnosticsJournal,
  writeEmergencyCapsuleTextSync,
  type SaveManagerDeps,
} from '@/adapters/storage/save-manager';
import {
  decodeSaveEnvelopeText,
  encodeSaveEnvelopeText,
} from '@/engine/persistence/save-envelope';

export type SaveFileParseResult =
  | { status: 'success'; state: GameState }
  | { status: 'error'; message: string };

export type SaveFileImportResult =
  | { status: 'success'; state: GameState }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

export function serializeSaveFile(state: GameState): string {
  // #1071 + #2455 (M1.1): compact JSON inside a versioned, checksummed SaveEnvelope
  // with a trailing newline. `parseSaveFile` accepts both enveloped and legacy bare saves.
  return encodeSaveEnvelopeText(state);
}

export function parseSaveFile(raw: string): SaveFileParseResult {
  const decoded = decodeSaveEnvelopeText(raw);
  if (!decoded.ok) {
    return { status: 'error', message: decoded.message };
  }

  // Unsanitized: `src/application/save-repository.ts` cleans, migrates, and validates
  // an imported file before anything draws it.
  return { status: 'success', state: decoded.payload };
}

export async function importSaveFromFile(adapter: SaveFileAdapter): Promise<SaveFileImportResult> {
  const imported: SaveFileReadResult = await adapter.importText();
  if (imported.status !== 'success') {
    return imported;
  }

  return parseSaveFile(imported.text);
}

export function createSaveStore(
  getFileAdapter: () => Promise<SaveFileAdapter>,
  options?: SaveManagerDeps & { readonly manager?: ReturnType<typeof createSaveManager> },
): SaveStore {
  const manager = options?.manager ?? (options ? createSaveManager(options) : {
    autoSave,
    saveGame,
    loadGame,
    loadSaveEntry,
    loadMostRecentAutoSaveEntry,
    retireLegacyAutosaveIfRealAutosavesExist,
    rewriteLoadedSaveEntry,
    hasAutoSave,
    listSaves,
    deleteSaveEntry,
    loadSettings,
    saveSettings,
    readInvariantJournal,
    clearInvariantJournal,
    readDiagnosticsJournal,
    writeDiagnosticsJournal,
    clearDiagnosticsJournal,
    readEmergencyCapsuleTextSync,
    writeEmergencyCapsuleTextSync,
    clearEmergencyCapsuleTextSync,
    inspectPlaythroughDurableProgress,
    recordEmergencyRecoveryNotice,
    consumeEmergencyRecoveryNotice,
  });
  const exportTextFile = async (fileName: string, text: string): Promise<SaveFileExportOutcome> =>
    (await getFileAdapter()).exportText(fileName, text);
  return {
    autoSave: manager.autoSave,
    saveGame: manager.saveGame,
    loadGame: manager.loadGame,
    loadSaveEntry: manager.loadSaveEntry,
    loadMostRecentAutoSaveEntry: manager.loadMostRecentAutoSaveEntry,
    retireLegacyAutosave: manager.retireLegacyAutosaveIfRealAutosavesExist,
    rewriteLoadedSaveEntry: manager.rewriteLoadedSaveEntry,
    hasAutoSave: manager.hasAutoSave,
    listSaves: manager.listSaves,
    withLegacyAutoSave,
    groupSaveEpics,
    deleteSaveEntry: manager.deleteSaveEntry,
    loadSettings: manager.loadSettings,
    saveSettings: manager.saveSettings,
    exportSaveFile: state => exportTextFile(`conquestoria-save-turn${state.turn}.json`, serializeSaveFile(state)),
    exportTextFile,
    importSaveFromFile: async () => importSaveFromFile(await getFileAdapter()),
    readInvariantJournal: manager.readInvariantJournal,
    clearInvariantJournal: manager.clearInvariantJournal,
    readDiagnosticsJournal: manager.readDiagnosticsJournal,
    writeDiagnosticsJournal: manager.writeDiagnosticsJournal,
    clearDiagnosticsJournal: manager.clearDiagnosticsJournal,
    readEmergencyCapsuleTextSync: manager.readEmergencyCapsuleTextSync,
    writeEmergencyCapsuleTextSync: manager.writeEmergencyCapsuleTextSync,
    clearEmergencyCapsuleTextSync: manager.clearEmergencyCapsuleTextSync,
    inspectPlaythroughDurableProgress: manager.inspectPlaythroughDurableProgress,
    recordEmergencyRecoveryNotice: manager.recordEmergencyRecoveryNotice,
    consumeEmergencyRecoveryNotice: manager.consumeEmergencyRecoveryNotice,
  };
}
