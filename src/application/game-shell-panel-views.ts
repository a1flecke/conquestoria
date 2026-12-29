/**
 * #2056 B4: the game-shell group of the panel port (`PanelViews.shell`): the persistent frame around the map (navigation,
 * outliner, notifications), the pause menu, the map legend and the keyboard cursor's caption. Split from
 * `panel-views-port.ts`, which imports the group from here, to keep that file under the 1,000-line ceiling; this module
 * imports nothing from it.
 */
import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import type { OpponentChallenge } from '@/core/types/ai';
import type { NotificationEntry } from '@/core/notification-log';
import type { Notifier, SaveFileExportOutcome } from '@/application/ports';
import type { SavePanelStorage } from '@/application/campaign-entry-panel-views';

export interface PrimaryActionBarCallbacks {
  onOpenCouncil: () => void;
  onOpenTech: () => void;
  onOpenCity: () => void;
  onOpenEspionage: () => void;
  onOpenDiplomacy: () => void;
  onOpenMarketplace: () => void;
  onEndTurn: () => void | Promise<void>;
  /** Shows every turn in flight as busy, also one the button did not start; returns how to stop. */
  followEndTurns?: (show: (pending: Promise<void>) => void) => () => void;
  onNextUnit: () => void;
  onOpenNotificationLog: () => void;
  onToggleIconLegend: () => void;
  onOpenWonderAtlas: () => void;
  onOpenVictoryProgress: () => void;
  onOpenPirateWaters?: () => void;
  onOpenHallOfFame?: () => void;
  onOpenMenu: () => void;
  iconLegendOverlay?: HTMLElement;
  supplyOverlayEnabled: boolean;
  onToggleSupplyOverlay: () => boolean;
  outlinerOpen?: boolean;
  onToggleOutliner?: () => boolean;
}

/** The desktop outliner as the application drives it. */
export interface GameShellOutliner {
  render(state: GameState): void;
  isOpen(): boolean;
  close(): void;
  toggle(state?: GameState): boolean;
}

export interface GameShellCallbacks extends PrimaryActionBarCallbacks {
  onMapInsetsChange?: (bottom: number, right: number) => void;
  onSelectOutlinerCity?: (cityId: string, position: HexCoord) => void;
  onSelectOutlinerUnit?: (unitId: string, position: HexCoord) => void;
  onOutlinerReady?: (outliner: GameShellOutliner) => void;
}

export interface NotificationCenterDeps {
  readonly layer: HTMLElement;
  readonly getState: () => GameState;
  /** REQUIRED: see `NotificationDeliveryDeps.recordBookkeeping` (#1996). */
  readonly recordBookkeeping: (next: GameState) => void;
  readonly isSuppressed: () => boolean;
  /**
   * REQUIRED. `undefined` means "play the generic notification chime" --
   * a specific cue means "play that bespoke stinger instead". Deliberately
   * not defaulted to a sentinel string here: a real sfxCue value could
   * collide with a magic default and silently play the wrong sound.
   * An optional callback here would silently mute game audio on a wiring mistake.
   */
  readonly playCue: (cue: string | undefined) => void;
  /**
   * REQUIRED. Clicking a toast recenters the camera on its target — the same
   * callback shape `createNotificationLogPanel` already takes as `onFocusTarget`.
   * An optional callback here would silently drop that behavior on a wiring mistake.
   */
  readonly onFocusTarget: (target: NotificationEntry['target']) => void;
}

export interface KeyboardCursorStatus {
  announce(text: string): void;
  hide(): void;
}

/** One journal entry as the section shows it: the shape `readInvariantJournal` (`save-manager.ts`) returns. */
export interface InvariantJournalEntryView {
  readonly turn: number;
  readonly recordedAt: number;
  readonly violations: readonly { readonly invariant: string; readonly count: number }[];
}

export interface InvariantJournalSectionDeps {
  readJournal: () => Promise<readonly InvariantJournalEntryView[]>;
  clearJournal: () => Promise<void>;
  /** Put text on the clipboard; rejects when the browser refuses. Defaults to the Clipboard API. */
  copyText?: (text: string) => Promise<void>;
}

export interface AudioSettingsSnapshot {
  masterVolume: number;
  musicVolume: number;
  sfxVolume: number;
  stingerVolume: number;
  musicEnabled: boolean;
  soundEnabled: boolean;
  stingerEnabled: boolean;
}

export interface PauseMenuCallbacks {
  saveStorage: SavePanelStorage;
  turn: number;
  civName: string;
  onResume: () => void;
  onSave: (slotId: string, name: string) => Promise<void>;
  onNewGame: () => void;
  autoSave: () => Promise<void>;
  onOpenBestiary: () => void;
  // Spec 3: per-channel audio settings
  audioSettings: AudioSettingsSnapshot;
  onAudioSettingChange: (key: keyof AudioSettingsSnapshot, value: number | boolean) => void;
  opponentChallenge: OpponentChallenge;
  pendingOpponentChallenge?: OpponentChallenge;
  onOpponentChallengeChange: (challenge: OpponentChallenge) => void;
  // Per-player challenge for the human whose turn it currently is — governs
  // crisis/unrest knobs for their own empire only, never AI behavior.
  personalChallenge: OpponentChallenge;
  pendingPersonalChallenge?: OpponentChallenge;
  onPersonalChallengeChange: (challenge: OpponentChallenge) => void;
  // #544 MR2: end-turn supply-warning delivery filter.
  supplyWarningPreference: 'all' | 'critical' | 'off';
  onChangeSupplyWarningPreference: (preference: 'all' | 'critical' | 'off') => void;
  // #545 MR7: superweapons (nukes) on/off, changeable mid-game -- the
  // concrete mechanism behind a legacy save's "opt in afterward."
  superweaponsPreference: 'off' | 'on';
  onChangeSuperweaponsPreference: (preference: 'off' | 'on') => void;
  // #1995: read and clear the device-local save-check (invariant) journal.
  saveHealth: InvariantJournalSectionDeps;
  // #1997: export local diagnostics bundle (save + journal + build ID).
  onExportDiagnostics?: () => Promise<SaveFileExportOutcome>;
}

export interface GameShellPanelViews {
  /** Rebuilds `#game-shell` in `container`, replacing any earlier one; it creates the `#notifications` layer. */
  gameShell(container: HTMLElement, callbacks: GameShellCallbacks): HTMLElement;
  notificationCenter(deps: NotificationCenterDeps): Notifier;
  iconLegend(viewerTechs: ReadonlySet<string>): HTMLElement;
  pauseMenu(container: HTMLElement, callbacks: PauseMenuCallbacks): HTMLElement;
  keyboardCursorStatus(layer: HTMLElement): KeyboardCursorStatus;
}
