import type { LoadedSaveEntry, SaveRepository } from '@/application/ports';
import * as saveManager from '@/adapters/storage/save-manager';
import {
  encodeEmergencySaveCapsule,
  prepareEmergencyCapsuleContext,
} from '@/engine/persistence/emergency-save-capsule';

// A pass-through to the (usually mocked) store functions, without repair: for controller tests. Tests of real save
// behaviour use `./saves`, which composes the store the way the game does.
export function createModuleBackedSaveRepository(): SaveRepository {
  return {
    autoSave: state => saveManager.autoSave(state, state),
    prepareEmergencySaveSync: state => prepareEmergencyCapsuleContext(state),
    saveEmergencyCapsuleSync: state => {
      const encoded = encodeEmergencySaveCapsule(state);
      if (!encoded.ok) {
        return {
          ok: false,
          code: encoded.reason.code === 'size-limit' ? 'size-limit' : 'encode-failed',
          message: encoded.reason.message,
          latencyMs: 0,
        };
      }
      const written = saveManager.writeEmergencyCapsuleTextSync(encoded.capsule);
      if (!written.ok) {
        return { ok: false, code: written.code, message: written.message, latencyMs: encoded.latencyMs };
      }
      return {
        ok: true,
        status: written.status,
        playthroughId: encoded.playthroughId,
        turn: encoded.turn,
        commandSequence: encoded.commandSequence,
        rawEnvelopeChars: encoded.rawEnvelopeChars,
        packedJsonChars: encoded.packedJsonChars,
        encodedChars: encoded.encodedChars,
        utf16Bytes: encoded.utf16Bytes,
        latencyMs: encoded.latencyMs,
      };
    },
    consumeEmergencyRecoveryNotice: () => saveManager.consumeEmergencyRecoveryNotice(),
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
