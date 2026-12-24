import type { Civilization, GameState } from '@/core/types';
import { sanitizeHexColor } from '@/kernel/html-safety';
import type { SaveFileAdapter, SaveFileExportOutcome, SaveFileReadResult, SaveRepository } from '@/app/ports';
import {
  autoSave,
  clearDiagnosticsJournal,
  clearInvariantJournal,
  deleteSaveEntry,
  hasAutoSave,
  listSaveEpics,
  listSaves,
  loadAutoSave,
  loadGame,
  loadMostRecentAutoSaveEntry,
  loadSaveEntry,
  loadSettings,
  readDiagnosticsJournal,
  readInvariantJournal,
  rewriteLoadedSaveEntry,
  saveGame,
  saveSettings,
  writeDiagnosticsJournal,
} from '@/storage/save-manager';

export type SaveFileParseResult =
  | { status: 'success'; state: GameState }
  | { status: 'error'; message: string };

export type SaveFileImportResult =
  | { status: 'success'; state: GameState }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

function withSanitizedColors(state: GameState): GameState {
  const civilizations = Object.fromEntries(Object.entries(state.civilizations).map(([civId, civ]) => {
    // An imported file is not proof of the type: a record may lack its color, or not be a record at all.
    const imported: Partial<Civilization> = civ;
    return [civId, isRecord(imported) && imported.color !== undefined ? { ...civ, color: sanitizeHexColor(imported.color) } : civ];
  }));
  const customCivs = state.settings?.customCivilizations;
  if (!Array.isArray(customCivs)) return { ...state, civilizations };
  const customCivilizations = customCivs.map(def => (
    isRecord(def) && 'color' in def ? { ...def, color: sanitizeHexColor(def.color) } : def
  ));
  return { ...state, civilizations, settings: { ...state.settings, customCivilizations } };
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

  return { status: 'success', state: withSanitizedColors(parsed) };
}

export async function exportMostRecentAutoSave(adapter: SaveFileAdapter): Promise<SaveFileExportOutcome> {
  let state = await loadAutoSave();
  if (!state && typeof listSaves === 'function' && typeof loadGame === 'function') {
    const manualSaves = await listSaves({ includeAutoSave: false });
    if (manualSaves[0]) {
      state = await loadGame(manualSaves[0].id);
    }
  }
  if (!state) {
    return { status: 'error', message: 'No save to export.' };
  }

  return adapter.exportText(`conquestoria-save-turn${state.turn}.json`, serializeSaveFile(state));
}

export async function importSaveFromFile(adapter: SaveFileAdapter): Promise<SaveFileImportResult> {
  const imported: SaveFileReadResult = await adapter.importText();
  if (imported.status !== 'success') {
    return imported;
  }

  return parseSaveFile(imported.text);
}

export function createSaveRepository(getFileAdapter: () => Promise<SaveFileAdapter>): SaveRepository {
  return {
    autoSave,
    saveGame,
    loadSaveEntry,
    loadMostRecentAutoSaveEntry,
    rewriteLoadedSaveEntry,
    hasAutoSave,
    listSaves,
    listSaveEpics,
    deleteSaveEntry,
    loadSettings,
    saveSettings,
    exportMostRecentAutoSaveToFile: async () => exportMostRecentAutoSave(await getFileAdapter()),
    exportTextFile: async (fileName, text) => (await getFileAdapter()).exportText(fileName, text),
    importSaveFromFile: async () => importSaveFromFile(await getFileAdapter()),
    readInvariantJournal,
    clearInvariantJournal,
    readDiagnosticsJournal,
    writeDiagnosticsJournal,
    clearDiagnosticsJournal,
  };
}
