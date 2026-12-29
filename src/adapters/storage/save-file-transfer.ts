import type { GameState } from '@/core/types';
import type { SaveFileAdapter, SaveFileExportOutcome, SaveFileReadResult, SaveStore } from '@/application/ports';
import {
  autoSave,
  clearDiagnosticsJournal,
  clearEmergencyCapsuleTextSync,
  clearInvariantJournal,
  consumeEmergencyRecoveryNotice,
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

export function createSaveStore(getFileAdapter: () => Promise<SaveFileAdapter>): SaveStore {
  const exportTextFile = async (fileName: string, text: string): Promise<SaveFileExportOutcome> =>
    (await getFileAdapter()).exportText(fileName, text);
  return {
    autoSave,
    saveGame,
    loadGame,
    loadSaveEntry,
    loadMostRecentAutoSaveEntry,
    retireLegacyAutosave: retireLegacyAutosaveIfRealAutosavesExist,
    rewriteLoadedSaveEntry,
    hasAutoSave,
    listSaves,
    withLegacyAutoSave,
    groupSaveEpics,
    deleteSaveEntry,
    loadSettings,
    saveSettings,
    exportSaveFile: state => exportTextFile(`conquestoria-save-turn${state.turn}.json`, serializeSaveFile(state)),
    exportTextFile,
    importSaveFromFile: async () => importSaveFromFile(await getFileAdapter()),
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
  };
}
