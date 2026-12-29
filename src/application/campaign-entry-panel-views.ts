/**
 * #2056 B4: the campaign-entry group of the panel port (`PanelViews.campaignEntry`): the main menu, the new-campaign
 * setup screens and entry into a stored or imported campaign. Split from `panel-views-port.ts`, which imports the group
 * from here, to keep that file under the 1,000-line ceiling; this module imports nothing from it.
 */
import type { CustomCivDefinition, GameState, HotSeatConfig, MapScript, SoloSetupConfig } from '@/core/types';
import type { OpponentChallenge } from '@/core/types/ai';
import type { LoadedSaveEntry, SaveEntrySource, SaveRepository } from '@/application/ports';

export type SavePanelStorage = Pick<
  SaveRepository,
  'listSaves' | 'listSaveEpics' | 'deleteSaveEntry' | 'hasAutoSave' | 'exportMostRecentAutoSaveToFile' | 'importSaveFromFile'
> & {
  readonly consumeEmergencyRecoveryNotice?: SaveRepository['consumeEmergencyRecoveryNotice'];
};

export interface SavePanelCallbacks {
  onNewGame: () => void;
  onContinue: (invoker: HTMLButtonElement) => Promise<void> | void;
  onLoadEntry: (source: SaveEntrySource, invoker: HTMLButtonElement) => Promise<void> | void;
  /**
   * Persists the save. The panel stays open while this is pending, shows a
   * retryable error if it rejects, and is closed by the panel itself (the one
   * owner) when it fulfils. Callers must NOT dismiss the panel.
   */
  onSaveToSlot?: (slotId: string, name: string) => Promise<void> | void;
  onImportSave?: (state: GameState, invoker: HTMLButtonElement) => Promise<void> | void;
}

export interface GameModeSelectCallbacks {
  initialTitle?: string;
  onChooseSolo: (title: string) => void;
  onChooseHotSeat: (title: string) => void;
  onCancel?: () => void;
}

export interface CampaignSetupCallbacks {
  settings: Pick<SaveRepository, 'loadSettings' | 'saveSettings'>;
  /** May return a promise while geographic map data loads (#1456); the screen shows the busy/error state. */
  onStartSolo: (config: SoloSetupConfig) => void | Promise<void>;
  /**
   * The map the player currently has selected (called once for the default and on every change). A hint so the
   * owner can prepare in the background, e.g. prefetch a geographic map's data (#1456); it never blocks or fails.
   */
  onMapScriptChosen?: (mapScript: MapScript) => void;
  onCancel: () => void;
  onCustomCivilizationsChanged?: (customCivilizations: readonly CustomCivDefinition[]) => void;
  initialTitle?: string;
}

export interface CampaignSetupOptions {
  initialCustomCivilizations?: readonly CustomCivDefinition[];
}

export interface HotSeatSetupCallbacks {
  settings: Pick<SaveRepository, 'loadSettings' | 'saveSettings'>;
  /** May return a promise while geographic map data loads (#1456); the review screen shows the busy/error state. */
  onComplete: (config: HotSeatConfig, opponentChallenge?: OpponentChallenge) => void | Promise<void>;
  /** The map currently selected (the default on open, then each change): a background-prepare hint, see campaign-setup (#1456). */
  onMapScriptChosen?: (mapScript: MapScript) => void;
  onCancel: () => void;
  onCustomCivilizationsChanged?: (customCivilizations: readonly CustomCivDefinition[]) => void;
}

export interface HotSeatSetupOptions {
  initialCustomCivilizations?: readonly CustomCivDefinition[];
}

export type CampaignEntryCandidate =
  | { kind: 'stored'; loaded: LoadedSaveEntry }
  | { kind: 'import'; state: GameState };

export interface LegacyOpponentChallengePromptOptions {
  hotSeat: boolean;
  returnFocusTo?: HTMLElement;
  onContinue: (challenge: OpponentChallenge) => Promise<void>;
  onCancel: () => void;
}

/** What entering a loaded or imported campaign needs from its caller. */
export interface CampaignEntryHandlers {
  persistStoredChoice: SaveRepository['rewriteLoadedSaveEntry'];
  persistImport: SaveRepository['autoSave'];
  onReady: (state: GameState) => void;
}

/** The main menu and new-campaign setup screens, and the legacy-save question. */
export interface CampaignEntryPanelViews {
  savePanel(container: HTMLElement, storage: SavePanelStorage, callbacks: SavePanelCallbacks): Promise<void>;
  gameModeSelect(container: HTMLElement, callbacks: GameModeSelectCallbacks): HTMLElement;
  campaignSetup(container: HTMLElement, callbacks: CampaignSetupCallbacks, options?: CampaignSetupOptions): HTMLElement;
  hotSeatSetup(container: HTMLElement, callbacks: HotSeatSetupCallbacks, options?: HotSeatSetupOptions): void;
  /** Asks a legacy save's opponent-challenge question, used while entering it (`campaign-entry-flow`). */
  legacyChallengePrompt(container: HTMLElement, options: LegacyOpponentChallengePromptOptions): HTMLElement;
}
