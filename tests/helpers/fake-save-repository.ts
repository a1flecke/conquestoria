import { vi } from 'vitest';
import type { SaveRepository } from '@/application/ports';
import type { GameState } from '@/core/types';

export function createFakeSaveRepository(overrides: Partial<SaveRepository> = {}): SaveRepository {
  let settings: GameState['settings'] | undefined;
  return {
    autoSave: vi.fn(async () => {}),
    prepareEmergencySaveSync: vi.fn(),
    saveEmergencyCapsuleSync: vi.fn((state: GameState) => ({
      ok: true as const,
      status: 'written' as const,
      playthroughId: state.playthroughId ?? state.gameId ?? 'fake-pt',
      turn: state.turn,
      commandSequence: state.commandSequence ?? 0,
      rawEnvelopeChars: 0,
      packedJsonChars: 0,
      encodedChars: 0,
      utf16Bytes: 0,
      latencyMs: 0,
    })),
    consumeEmergencyRecoveryNotice: vi.fn(() => null),
    saveGame: vi.fn(async () => {}),
    loadSaveEntry: vi.fn(async () => undefined),
    loadMostRecentAutoSaveEntry: vi.fn(async () => undefined),
    rewriteLoadedSaveEntry: vi.fn(async () => {}),
    hasAutoSave: vi.fn(async () => false),
    listSaves: vi.fn(async () => []),
    listSaveEpics: vi.fn(async () => []),
    deleteSaveEntry: vi.fn(async () => {}),
    loadSettings: vi.fn(async () => settings),
    saveSettings: vi.fn(async (next: GameState['settings']) => {
      settings = next;
    }),
    exportMostRecentAutoSaveToFile: vi.fn(async () => ({ status: 'cancelled' as const })),
    exportTextFile: vi.fn(async () => ({ status: 'cancelled' as const })),
    importSaveFromFile: vi.fn(async () => ({ status: 'cancelled' as const })),
    readInvariantJournal: vi.fn(async () => []),
    clearInvariantJournal: vi.fn(async () => {}),
    readDiagnosticsJournal: vi.fn(async () => []),
    writeDiagnosticsJournal: vi.fn(async () => {}),
    clearDiagnosticsJournal: vi.fn(async () => {}),
    ...overrides,
  };
}
