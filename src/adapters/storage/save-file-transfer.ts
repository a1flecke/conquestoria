import type { GameState } from '@/core/types';
import type { SaveFileAdapter, SaveFileExportOutcome, SaveFileReadResult, SaveStore } from '@/application/ports';
import {
  autoSave,
  clearDiagnosticsJournal,
  clearInvariantJournal,
  deleteSaveEntry,
  groupSaveEpics,
  hasAutoSave,
  listSaves,
  loadGame,
  loadMostRecentAutoSaveEntry,
  loadSaveEntry,
  loadSettings,
  readDiagnosticsJournal,
  readInvariantJournal,
  retireLegacyAutosaveIfRealAutosavesExist,
  rewriteLoadedSaveEntry,
  saveGame,
  saveSettings,
  withLegacyAutoSave,
  writeDiagnosticsJournal,
} from '@/adapters/storage/save-manager';
import { isRecord } from '@/kernel/guards';

export type SaveFileParseResult =
  | { status: 'success'; state: GameState }
  | { status: 'error'; message: string };

export type SaveFileImportResult =
  | { status: 'success'; state: GameState }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

function isGameStateShape(value: unknown): value is GameState {
  if (
    !isRecord(value)
    || !Number.isFinite(value.turn)
    || typeof value.currentPlayer !== 'string'
    || !isRecord(value.civilizations)
    || !isRecord(value.cities)
    || !isRecord(value.units)
    || !isRecord(value.map)
  ) {
    return false;
  }
  if (
    !Number.isFinite(value.map.width)
    || !Number.isFinite(value.map.height)
    || typeof value.map.wrapsHorizontally !== 'boolean'
    || !isRecord(value.map.tiles)
  ) {
    return false;
  }
  return isRecord(value.civilizations[value.currentPlayer]);
}

export function serializeSaveFile(state: GameState): string {
  // #1071: compact JSON, not 2-space pretty-printed. The indentation inflated the
  // canonical save/export payload ~1.8x (e1 5.22 MB -> 2.91 MB, e2 7.78 MB ->
  // 4.30 MB on the crowded fixture) for no functional reason -- `parseSaveFile`
  // uses `JSON.parse`, which accepts either form, so old pretty-printed exports
  // still import. The trailing newline is kept.
  return `${JSON.stringify(state)}\n`;
}

export function parseSaveFile(raw: string): SaveFileParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'error', message: 'Invalid save file: JSON could not be parsed.' };
  }

  if (!isGameStateShape(parsed)) {
    return { status: 'error', message: 'Invalid save file: missing required game state fields.' };
  }

  // Unsanitized: `src/application/save-repository.ts` cleans an imported file before anything draws it.
  return { status: 'success', state: parsed };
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
  };
}
