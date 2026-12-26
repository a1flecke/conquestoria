import type { GameState } from '@/core/types';
import { sanitizeImportedSave } from '@/engine/persistence/imported-save';
import { parseSaveFile, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';

export function saveAndReload(state: GameState): GameState {
  const parsed = parseSaveFile(serializeSaveFile(state));
  if (parsed.status !== 'success') throw new Error(`save file did not round-trip: ${parsed.message}`);
  return normalizeLoadedState(sanitizeImportedSave(parsed.state));
}
