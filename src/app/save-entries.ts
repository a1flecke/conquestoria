import type { SaveSlotMeta } from '@/core/types';
import type { NormalizedGameState } from '@/storage/save-state-normalization';

export interface SaveEntrySource {
  id: string;
  kind: 'manual' | 'autosave';
}

export interface LoadedSaveEntry {
  state: NormalizedGameState;
  source: SaveEntrySource;
}

export interface SaveEpic {
  gameId: string;
  title: string;
  latestTurn: number;
  latestPlayed: string;
  gameMode: SaveSlotMeta['gameMode'];
  playerNames?: string[];
  saves: SaveSlotMeta[];
}
