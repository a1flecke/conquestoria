import type { GameState } from '@/core/types';
import { parseSaveFile, serializeSaveFile } from '@/storage/save-file-transfer';
import { normalizeLoadedState } from '@/storage/save-manager';

export function saveAndReload(state: GameState): GameState {
  const parsed = parseSaveFile(serializeSaveFile(state));
  if (parsed.status !== 'success') throw new Error(`save file did not round-trip: ${parsed.message}`);
  return normalizeLoadedState(parsed.state);
}
