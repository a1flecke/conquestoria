/**
 * Narrow ports the composition root depends on.
 *
 * Controllers extracted from `src/main.ts` import from this module and nothing
 * else concrete — no `RenderLoop`, no `AudioContext`, no `HTMLCanvasElement`.
 * That keeps test doubles drop-in replacements (LSP) and keeps `main.ts` the
 * only module that constructs concrete services (DIP).
 *
 * Composition-root rules: CLAUDE.md ("`src/main.ts` is a composition root only") and
 * `tests/application/architecture-boundaries.test.ts`.
 */
import type { SpriteMarkup } from '@/kernel/trusted-markup';
import type { CombatResult, GameState, HexCoord, SaveSlotMeta } from '@/core/types';
import type { NormalizedGameState } from '@/engine/persistence/save-state-normalization';
import type { NotificationEntry } from '@/core/notification-log';
import type { StrategicLaunchPreviewPresentation } from '@/systems/strategic-launch-preview-presentation';
import type { EventBus } from '@/kernel/event-bus';
import type { NotificationSink } from '@/application/notification-routes/notification-sink';
import type { PendingCityCaptureChoice } from '@/application/city-assault-flow';
import type { LandUnitWaterRecovery } from '@/domain/units';
import type { FactionPalette } from '@/application/view-models/faction-palette';
import type { Camera } from '@/application/view-models/camera';
import type { HexHighlight } from '@/application/view-models/hex-highlight';
import type { CityBadgeSlot, CityBadgeSlotLayout } from '@/application/view-models/city-badge-slots';
import type { GeneralAbilityMoment } from '@/systems/great-general-ability-presentation';
import type { WonderVisualDefinition } from '@/application/view-models/wonders/wonder-visual-catalog';
import type { CurtainView } from '@/engine/views';
import type { RenderCombatPresentation, RenderMovingUnit, RenderSceneView } from '@/application/view-models/map-render-view.types';

/**
 * The single owner of game state.
 *
 * Before this port existed, publishing a state change correctly meant writing
 * three statements in the right order (`gameState = …`, `renderLoop.setGameState(…)`,
 * `updateHUD()`), and 46 of 93 assignment sites in `main.ts` did not write all
 * three. `commit()` makes that invariant structural instead of a discipline.
 * #1015 finished that job: the silent write is gone from this interface (68 call
 * sites converted to `commit`/`batch`, four named exceptions behind
 * `UnpublishedStateWriter`). See `.claude/rules/session-publication.md`.
 */
export interface GameStateReader {
  /** Reads the active campaign or throws before one is installed. Never cache across an await. */
  getState(): GameState;

  /** Read state from callers that can run before campaign entry. */
  getStateIfPresent(): GameState | undefined;

  /** Returns an unsubscribe function, matching EventBus.on's contract. */
  subscribe(listener: (state: GameState) => void): () => void;
}

/**
 * The write half of the session (#1976). A consumer that only shows state (presentation registrars, the recorder,
 * read-only panels) depends on `GameStateReader` alone, so being able to publish is visible in its dependencies.
 */
export interface GameStateWriter {
  /**
   * Replace the state and refresh every subscriber (renderer, HUD, open panels).
   * This is the ONLY correct way to publish a state change to the player.
   *
   * Notifies synchronously. Do not add microtask coalescing: async refresh would
   * change observable ordering in `endTurn` and in the hot-seat handoff.
   */
  commit(next: GameState): void;

  /** Read-modify-commit. `fn` must be pure and must not mutate its argument. */
  update(fn: (state: GameState) => GameState): void;

  /**
   * Run a multi-step transition and publish ONCE, synchronously, when the
   * outermost `batch` returns (or throws). Every `commit`/`update` inside applies
   * to `getState()` immediately but defers publication, so a handler that writes
   * several times, emits bus events and shows notifications refreshes the
   * renderer/HUD/panels exactly once, at the end, with the final state -- the
   * same observable result the old "write silently, then refresh by hand" code
   * aimed for, without a hand-written refresh to forget (#1015).
   *
   * Nested batches coalesce into the outermost one. A batch that never wrote
   * publishes nothing. Do NOT `await` inside `fn`: publication would be deferred
   * across an async gap. Wrap the whole synchronous body and `return` its value:
   * a bare `return` inside the callback only leaves the callback.
   */
  batch<T>(fn: () => T): T;
}

/** Reads and publishes the one game state: what an action controller needs. */
export interface GameSession extends GameStateReader, GameStateWriter {}

/**
 * Why a transition is allowed to change `GameSession` state WITHOUT publishing.
 * Closed set: a new reason is a design decision, made here and pinned in
 * `architecture-boundaries.test.ts`, never at a call site.
 *
 * - `pre-world-entry`: state is being installed before the renderer/HUD/panels
 *   exist for it; `startGame()` (or the handoff overlay) publishes it.
 * - `viewer-not-yet-revealed`: hot-seat handoff. The next player's state is
 *   adopted while an overlay hides it; publishing would flash their fog, yields
 *   and units to the previous viewer. `enterViewerTurn` publishes.
 * - `presentation-deferred`: a caller publishes after it has captured something
 *   the publication would destroy (e.g. AI moves to animate).
 * - `derived-bookkeeping`: a field with no renderer/HUD/panel projection, written
 *   from inside a visibility refresh that may itself run during a publication.
 * - `presentation-bookkeeping`: what the notifier and the advisor Council record about
 *   what they have already shown -- the notification log, the hot-seat handoff queue and
 *   the Council callback ledger (#1996). Either can run during a publication, a hot-seat
 *   handoff or a deferred end-turn round, where publishing would be wrong; the toast or
 *   advisor message is the presentation, and the log panel reads the state when it opens.
 */
export type UnpublishedReason =
  | 'pre-world-entry'
  | 'viewer-not-yet-revealed'
  | 'presentation-deferred'
  | 'derived-bookkeeping'
  | 'presentation-bookkeeping';

/**
 * The ONLY way to change session state without publishing (#1015). It is not on
 * `GameSession`; `bootstrap.ts` hands it to the few controllers that own one of
 * the reasons above, and `architecture-boundaries.test.ts` pins the exact
 * callers and counts. Everything else uses `commit`/`update`/`batch`.
 */
export interface UnpublishedStateWriter {
  adopt(next: GameState, reason: UnpublishedReason): void;
}

/**
 * "The next map tap means something special."
 *
 * This replaces four independent nullable flags in `main.ts`
 * (`pendingCityCaptureChoice`, `pendingJourneyUnitId`, `pendingAirMission`, and
 * `transport-ui-state`'s module-scope pending unload). Four nullables encode 16
 * representable states, of which only 5 are legal; `handleHexTap` disambiguated
 * them by checking in a fixed order, a precedence rule nothing documented or
 * tested. As a union, setting one intent structurally clears the others.
 */
export type PendingMapIntent =
  | { readonly kind: 'none' }
  | { readonly kind: 'journey'; readonly unitId: string }
  | { readonly kind: 'air-mission'; readonly unitId: string; readonly mission: 'strike' | 'recon' | 'patrol' }
  | { readonly kind: 'unload'; readonly transportId: string; readonly cargoUnitId: string; readonly range: readonly HexCoord[] }
  | { readonly kind: 'paradrop'; readonly unitId: string }
  | { readonly kind: 'air-assault'; readonly unitId: string }
  | { readonly kind: 'city-capture'; readonly choice: PendingCityCaptureChoice }
  /** #544 MR4: Last Stand's target-hex selection. `range` is precomputed at
   * pending-intent-set time from getEffectiveCommandStats(general).commandRange,
   * mirroring `unload`'s own precomputed-range convention exactly. */
  | { readonly kind: 'last-stand-target'; readonly unitId: string; readonly range: readonly HexCoord[] };

/**
 * A plain-value read of `SelectionStore` at one instant.
 *
 * Exists so `resolveMapTapIntent` (Phase 8) can be a pure function of a value
 * — `(state, selection: SelectionSnapshot, coord) => MapTapIntent` — instead
 * of closing over a live, mutable store.
 */
export interface SelectionSnapshot {
  readonly selectedUnitId: string | null;
  readonly movementRange: readonly HexCoord[];
  readonly attackRange: readonly HexCoord[];
  readonly pendingIntent: PendingMapIntent;
  readonly waterRecovery: LandUnitWaterRecovery;
}

/**
 * Owns everything about "what the player currently has selected and what their
 * next tap will do" — ten module-scope `let`s in `main.ts` before this port.
 */
export interface SelectionStore {
  /** A frozen-in-time value read; does not include pirate-panel focus. */
  snapshot(): SelectionSnapshot;

  getSelectedUnitId(): string | null;
  setSelectedUnitId(unitId: string | null): void;

  getWaterRecovery(): LandUnitWaterRecovery;
  setWaterRecovery(recovery: LandUnitWaterRecovery): void;

  getMovementRange(): readonly HexCoord[];
  getAttackRange(): readonly HexCoord[];
  /** Sets both ranges together — they are always computed and cleared as a pair. */
  setRanges(movement: readonly HexCoord[], attack: readonly HexCoord[]): void;

  getPirateSelection(): { factionId: string | null; historyId: string | null };
  setPirateSelection(factionId: string | null, historyId: string | null): void;

  getPendingIntent(): PendingMapIntent;
  /** Replaces the intent wholesale and re-arms mis-tap forgiveness. */
  setPendingIntent(intent: PendingMapIntent): void;

  /**
   * True the first time only, per pending-intent lifetime.
   *
   * Mis-tap forgiveness: the first tap outside a pending unload's legal range
   * warns once (toast + error SFX) and every tap after it stays silent, so a
   * child jabbing at the map is not machine-gunned with error sounds.
   */
  shouldWarnOnMistap(): boolean;

  /**
   * Resets the unit selection: selected unit, water recovery, both ranges, and
   * any pending intent EXCEPT a city-capture choice.
   *
   * The capture exception is deliberate and preserves existing behavior: the
   * capture panel owns its own lifecycle and `handleHexTap` returns early while
   * a choice is pending, so deselecting a unit must not silently strand a city
   * the player has already taken but not yet chosen to occupy or raze.
   */
  clear(): void;
}

/**
 * A single button in a `Notifier.choice` prompt.
 *
 * Matches the shape already used by `createPersistentChoiceNotification` at
 * main.ts:4156 (`danger` drives red destructive-action styling, e.g. the
 * espionage "Execute" button) — not a simplified `onSelect`-only shape.
 */
export interface ChoiceAction {
  readonly label: string;
  readonly danger?: boolean;
  readonly onClick: () => void;
}

/**
 * Everything `main.ts` uses to tell the player something happened.
 *
 * `toast` is the pure DOM enqueue (today's `enqueueToast`): it does not touch
 * the notification log. `showNotification`'s log-appending behavior for the
 * active player's own input stays a thin main.ts wrapper around `toast` so
 * the distinction `focusNotificationTarget`/`focusPirateTarget` rely on (a
 * toast that does not create a permanent log entry) is preserved exactly.
 */
export interface Notifier {
  toast(message: string, type: NotificationEntry['type'], target?: NotificationEntry['target'], sfxCue?: string): void;
  /** The full delivery contract: log always, toast if active viewer, queue for hot-seat. */
  readonly deliver: NotificationSink;
  /**
   * Append-only delivery for routine results (#419 notification fatigue): log
   * the entry, never toast, never queue a hot-seat handoff event. Use this for
   * expected, high-frequency consequences that the player can review in the
   * persistent log or the relevant panel.
   */
  readonly log: NotificationSink;
  /** A toast that stays until the player picks one of `actions`. */
  choice(message: string, actions: readonly ChoiceAction[]): void;
  /**
   * Stamps notifications produced inside `fn` with `turn` instead of the live
   * state's turn. REQUIRED — `endTurn` and `beginHotSeatHandoff` both wrap
   * `events.commitTo(bus)` in this so a completed round's notifications carry
   * the round's turn, not the new one.
   */
  withHappenedTurn<T>(turn: number, fn: () => T): T;
  /** Drops active/queued toasts and transient choice modals at a hot-seat handoff without touching persisted logs (#2471). */
  clearForHandoff?(): void;
}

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

export type SaveFileExportOutcome =
  | { status: 'success' }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

export type SaveFileReadResult =
  | { status: 'success'; text: string }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

/** #2056 B4: how the platform writes and reads one local text file; the browser and Tauri each implement it. */
export interface SaveFileAdapter {
  exportText(filename: string, text: string): Promise<SaveFileExportOutcome>;
  importText(): Promise<SaveFileReadResult>;
}

export type SaveFileImportOutcome =
  | { status: 'success'; state: GameState }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

/** #1995: one autosave invariant-journal entry. Only these fields leave storage (`readInvariantJournal`). */
export interface InvariantJournalRecord {
  readonly turn: number;
  readonly recordedAt: number;
  readonly violations: readonly { readonly invariant: string; readonly count: number }[];
}

/** #1997: local-only diagnostics journal entry kinds. */
export type DiagnosticsEventKind =
  | 'uncaught-error'
  | 'unhandled-rejection'
  | 'handled-failure'
  | 'invariant-violation'
  | 'save-failure';

/** #1997: one persisted diagnostics journal record (no player-identifying names, local only). */
export interface DiagnosticsJournalEntry {
  readonly seq: number;
  readonly recordedAt: number;
  readonly kind: DiagnosticsEventKind;
  readonly context: string;
  readonly errorName: string;
  readonly message: string;
  readonly turn?: number;
  readonly buildId?: string;
  readonly seed?: string;
}

/** A save exactly as stored: not yet repaired. `fromBackup` marks the localStorage mirror. */
export interface StoredSaveEntry {
  readonly state: GameState;
  readonly source: SaveEntrySource;
  readonly fromBackup: boolean;
  /** Optional known-good prior A/B generation to recover if canonical validation rejects the primary entry (#2457). */
  readonly recoveryFallback?: StoredSaveEntry;
}

export interface StoredSaveListing {
  readonly saves: SaveSlotMeta[];
  /** The pre-slot autosave, when it belongs in the list and so needs a row built from its repaired state. */
  readonly legacy?: StoredSaveEntry;
}

export type EmergencyCapsuleWriteFailureCode =
  | 'storage-unavailable'
  | 'quota-exceeded'
  | 'size-limit'
  | 'encode-failed';

export type EmergencyCapsuleWriteResult =
  | {
    readonly ok: true;
    readonly status: 'written' | 'unchanged';
    readonly playthroughId: string;
    readonly turn: number;
    readonly commandSequence: number;
    readonly rawEnvelopeChars: number;
    readonly packedJsonChars: number;
    readonly encodedChars: number;
    readonly utf16Bytes: number;
    readonly latencyMs: number;
  }
  | {
    readonly ok: false;
    readonly code: EmergencyCapsuleWriteFailureCode;
    readonly message: string;
    readonly latencyMs: number;
  };

export interface EmergencyRecoveryNotice {
  readonly kind: 'recovered' | 'corrupt-ignored' | 'promotion-failed';
  readonly message: string;
  readonly playthroughId?: string;
  readonly turn?: number;
}

export type EmergencyCapsuleTextWriteResult =
  | { readonly ok: true; readonly status: 'written' | 'unchanged' }
  | {
    readonly ok: false;
    readonly code: 'storage-unavailable' | 'quota-exceeded';
    readonly message: string;
  };

export type PlaythroughDurableProgress =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'present'; readonly turn: number; readonly commandSequence: number };

/** Storage without repair (#2056). `src/application/save-repository.ts` wraps it into the `SaveRepository` the game uses. */
export interface SaveStore extends Pick<SaveRepository,
  | 'saveGame' | 'rewriteLoadedSaveEntry' | 'hasAutoSave' | 'deleteSaveEntry' | 'loadSettings' | 'saveSettings'
  | 'exportTextFile' | 'importSaveFromFile' | 'readInvariantJournal' | 'clearInvariantJournal'
  | 'readDiagnosticsJournal' | 'writeDiagnosticsJournal' | 'clearDiagnosticsJournal'
  | 'consumeEmergencyRecoveryNotice'> {
  autoSave(state: GameState, audited: GameState): Promise<void>;
  loadGame(slotId: string): Promise<StoredSaveEntry | undefined>;
  loadSaveEntry(source: SaveEntrySource): Promise<StoredSaveEntry | undefined>;
  loadMostRecentAutoSaveEntry(): Promise<StoredSaveEntry | undefined>;
  retireLegacyAutosave(): Promise<boolean>;
  listSaves(options?: { includeAutoSave?: boolean }): Promise<StoredSaveListing>;
  withLegacyAutoSave(saves: readonly SaveSlotMeta[], state: GameState): SaveSlotMeta[];
  groupSaveEpics(saves: SaveSlotMeta[]): SaveEpic[];
  exportSaveFile(state: GameState): Promise<SaveFileExportOutcome>;
  readEmergencyCapsuleTextSync(): string | null;
  writeEmergencyCapsuleTextSync(capsuleText: string): EmergencyCapsuleTextWriteResult;
  clearEmergencyCapsuleTextSync(): void;
  inspectPlaythroughDurableProgress(playthroughId: string): Promise<PlaythroughDurableProgress>;
  recordEmergencyRecoveryNotice(notice: EmergencyRecoveryNotice): void;
}

export interface SaveRepository {
  autoSave(state: GameState): Promise<void>;
  /** Pre-warms deterministic emergency capsule context ahead of tab suspension (#2458 M1.4). */
  prepareEmergencySaveSync(state: GameState): void;
  /** Synchronously captures a compact compressed emergency capsule without awaiting promises (#2458 M1.4). */
  saveEmergencyCapsuleSync(state: GameState): EmergencyCapsuleWriteResult;
  /** Returns and clears the latest boot/promotion emergency recovery notice for UI display (#2458 M1.4). */
  consumeEmergencyRecoveryNotice(): EmergencyRecoveryNotice | null;
  saveGame(slotId: string, name: string, state: GameState): Promise<void>;
  loadSaveEntry(source: SaveEntrySource): Promise<LoadedSaveEntry | undefined>;
  loadMostRecentAutoSaveEntry(): Promise<LoadedSaveEntry | undefined>;
  rewriteLoadedSaveEntry(source: SaveEntrySource, state: GameState): Promise<void>;
  hasAutoSave(): Promise<boolean>;
  listSaves(options?: { includeAutoSave?: boolean }): Promise<SaveSlotMeta[]>;
  listSaveEpics(): Promise<SaveEpic[]>;
  deleteSaveEntry(entryId: string, kind: SaveEntrySource['kind']): Promise<void>;
  loadSettings(): Promise<GameState['settings'] | undefined>;
  saveSettings(settings: GameState['settings']): Promise<void>;
  exportMostRecentAutoSaveToFile(): Promise<SaveFileExportOutcome>;
  /** Writes a text file (a diagnostics bundle, a playtest log) through the platform's local save path. */
  exportTextFile(fileName: string, text: string): Promise<SaveFileExportOutcome>;
  importSaveFromFile(): Promise<SaveFileImportOutcome>;
  /** #1995: the device-local autosave invariant journal, oldest first. */
  readInvariantJournal(): Promise<InvariantJournalRecord[]>;
  clearInvariantJournal(): Promise<void>;
  /** #1997: the device-local diagnostics event journal, oldest first. */
  readDiagnosticsJournal(): Promise<DiagnosticsJournalEntry[]>;
  writeDiagnosticsJournal(entries: readonly DiagnosticsJournalEntry[]): Promise<void>;
  clearDiagnosticsJournal(): Promise<void>;
}

/**
 * #2056 B4: the sprite art the DOM panels draw (bestiary, beast banners, the city panel's production icons). The
 * renderer owns the sprite catalogs and implements this; `main.ts` hands it in, so `src/adapters/ui` never imports the renderer.
 * Every method returns null for an id with no art of that kind, and the panel keeps its emoji.
 */
export interface SpriteArt {
  /** A unit's catalogued SVG sprite, drawn in `palette`. */
  unitSvg(unitType: string, palette: FactionPalette): SpriteMarkup | null;
  /** A unit's production icon in its owner's colour (`ownerColor` null for a neutral owner): its PNG sheet or its SVG. */
  unitIcon(unitType: string, ownerColor: string | null): UnitIconSource | null;
  /** A building's catalogued SVG sprite, drawn in `palette`. */
  buildingSvg(buildingId: string, palette: FactionPalette): string | null;
  /** A building's painted production art with the owner's banner over it, `sizePx` square. */
  buildingArtSvg(buildingId: string, palette: FactionPalette, sizePx: number): string | null;
}

/** What a panel draws for a unit icon (#1535). The panel owns sizing, id numbering and the wrapper. */
export type UnitIconSource =
  | { readonly kind: 'png'; readonly html: string }
  | { readonly kind: 'svg'; readonly svg: string };

/**
 * #2056 B4: the map canvas as the application drives it. `RenderLoop` (src/adapters/renderer) implements it and `main.ts`
 * constructs that; controllers and the composition see only this. Each setter invalidates the canvas
 * (`.claude/rules/renderer-invalidation.md`), so a caller never asks for a repaint.
 */
export interface MapRenderer {
  readonly camera: Camera;
  /** Publishes a strictly viewer-scoped `MapRenderView` or empty `CurtainView` (#2472). */
  setRenderView(view: RenderSceneView): void;
  /** Optional hook so toggling the supply overlay can ask the composition root to re-project with supply data. */
  setSupplyOverlayChangeHandler?(handler: ((viewerId: string, enabled: boolean) => void) | null): void;
  /** Tears down outgoing seat canvas/sprites/caches and publishes only `CurtainView` until the next authorized commit (#2471). */
  enterCurtain?(curtain: CurtainView): void;
  getCurtainView?(): CurtainView | null;
  start(): void;
  resizeCanvas(): void;
  /** The touch input's pinch state, so a pinch never reads as a tap. */
  setTouchHandler(touch: PinchState): void;
  setKeyboardCursor(coord: HexCoord | null): void;
  setSelectedUnitId(unitId: string | null): void;
  setSelectedPirateFactionId(factionId: string | null): void;
  setHighlights(highlights: HexHighlight[]): void;
  clearHighlights(): void;
  setJourneyPath(path: HexCoord[] | null): void;
  setStrategicLaunchPreview(presentation: StrategicLaunchPreviewPresentation | null): void;
  /** Pans so a move from `from` to `to` stays in view below `topInset` screen pixels. */
  frameMovement(from: HexCoord, to: HexCoord, topInset: number): void;
  animateUnitMove(unit: RenderMovingUnit, path: HexCoord[], onComplete?: () => void, revealedTiles?: readonly HexCoord[]): void;
  animateUnitSlide(unit: RenderMovingUnit, destination: HexCoord): void;
  animateUnitAppear(position: HexCoord): void;
  hasMovingUnit(unitId: string): boolean;
  /** A timed map effect; returns its id. The application plays only the combat flash. */
  playEffect(type: 'combat-flash', duration: number, data: { coord: HexCoord }, onComplete?: () => void): string;
  applyCombatVisual(result: CombatResult, presentation?: RenderCombatPresentation): void;
  applyDeliveryVisual(unitId: string): void;
  applyPirateHeadquartersAssaultVisual(
    factionId: string, unitId: string, options: { destroyed: boolean; attackerSurvived: boolean },
  ): void;
  playGeneralAbility(moment: GeneralAbilityMoment): void;
  requestWonderDiscoveryHighlight(coord: HexCoord, visual: WonderVisualDefinition, options: { reducedMotion: boolean }): void;
  /** For `viewerId` (default: the current player). */
  isSupplyOverlayEnabled(viewerId?: string): boolean;
  toggleSupplyOverlay(): boolean;
  /** For `viewerId` (default: the current player). */
  isAirDefenseOverlayEnabled(viewerId?: string): boolean;
  toggleAirDefenseOverlay(): boolean;
  /** Screen points of every drawn copy of `coord` (one per wrap copy) the current viewer can see; [] before a state. */
  visibleHexCopies(coord: HexCoord): Array<{ x: number; y: number }>;
  /** Where `slot` of `cityId`'s badges is drawn, for each visible copy of the city; [] before a state. */
  cityBadgeSlots(cityId: string, slot: CityBadgeSlot): CityBadgeSlotLayout[];
}

/** The stingers a notification may ask for, which the audio catalog must define. */
export type { CrisisToastCue, WonderLossToastCue } from '@/application/notification-routes/notification-sink';

/** #2056 B4: the sound effects the application plays, by name (`src/adapters/audio/sfx.ts` defines each). */
export type SoundCue =
  | 'tap' | 'select' | 'error' | 'notification' | 'endTurn' | 'foundCity' | 'research'
  | 'combat' | 'bombard' | 'strategicStrike' | 'barbarianResurgence'
  | 'transportLoad' | 'transportUnload' | 'airScramble' | 'airRecon' | 'airRebase'
  | 'nationalProjectBuilt' | 'nationalProjectExpired';

/** Why a natural wonder's ambient bed stops. */
export type NaturalWonderAmbientStopReason =
  | 'codex-page-hidden'
  | 'map-focus-timeout'
  | 'panel-closed'
  | 'player-changed'
  | 'game-ended'
  | 'system-disposed';

/** Why a pirate headquarters' ambience stops. */
export type PirateAmbientStopReason =
  | 'panel-closed' | 'focus-changed' | 'player-changed'
  | 'game-ended' | 'muted' | 'system-disposed';

/**
 * #2056 B4: the game's audio as the application drives it. `AudioSystem` (src/adapters/audio) implements it and `main.ts`
 * constructs that; controllers, registrars and the composition see only this.
 */
export interface GameAudio {
  /** Binds the audio to a campaign: its event subscriptions, and whether presentation is currently suppressed. */
  start(state: GameState, bus: EventBus, getState?: () => GameState, isPresentationSuppressed?: () => boolean): void;
  /** Sends the sound effects through this system's mixer (volume and mute settings apply to them). */
  routeSoundEffects(): void;
  playCue(cue: SoundCue): void;
  playNotificationStinger(cue: string): Promise<void>;
  setMasterVolume(volume: number): void;
  setMusicVolume(volume: number): void;
  setSfxVolume(volume: number): void;
  setStingerVolume(volume: number): void;
  setMusicEnabled(enabled: boolean): void;
  setSfxEnabled(enabled: boolean): void;
  setStingerEnabled(enabled: boolean): void;
  playNaturalWonderDiscovery(wonderId: string): Promise<boolean>;
  playNaturalWonderReplay(wonderId: string): Promise<boolean>;
  startNaturalWonderCodexAmbient(wonderId: string): Promise<boolean>;
  startNaturalWonderMapFocusAmbient(wonderId: string): Promise<boolean>;
  stopNaturalWonderAmbient(reason: NaturalWonderAmbientStopReason): void;
  startPirateHeadquartersAmbience(factionId: string): Promise<boolean>;
  stopPirateAmbience(reason: PirateAmbientStopReason): void;
}

/** #2056 B4: whether a two-finger pinch is under way, so the renderer never reads one as a tap. */
export interface PinchState {
  readonly isPinching: boolean;
  onPinchChange?(listener: () => void): () => void;
}

/** What a pointer tap or long press on the map does. */
export interface InputCallbacks {
  onHexTap: (coord: HexCoord) => void;
  onHexLongPress: (coord: HexCoord) => void;
}

export interface KeyboardShortcutCallbacks {
  onOpenCouncil: () => void;
  onOpenTech: () => void;
  onEndTurn: () => void;
  onCenterUnit?: () => void;
  onFortify?: () => void;
  onSettle?: () => void;
  onNextUnit?: () => void;
  onStartJourney?: () => void;
  onToggleOutliner?: () => void;
  getSelectedUnitId?: () => string | null;
}

export interface KeyboardShortcutOptions {
  canHandle?: () => boolean;
}

export interface KeyboardMapCursorDeps {
  readonly target: Document;
  readonly getState: () => GameState;
  readonly getSelectedUnitId: () => string | null;
  /** The hex under the middle of the viewport; where the cursor starts when no unit is selected. */
  readonly getViewCenter: () => HexCoord;
  readonly isInteractionBlocked: () => boolean;
  /** Same entry as a pointer tap (`handleHexTap`). */
  readonly onTap: (coord: HexCoord) => void;
  /** `null` hides the cursor. */
  readonly onCursorChange: (coord: HexCoord | null) => void;
  readonly announce: (text: string) => void;
}

export interface KeyboardMapCursor {
  /** Hides the cursor (a viewer change must not carry the previous player's position over). */
  hide(): void;
  dispose(): void;
}

/**
 * #2056 B4: the devices that drive the map: touch, mouse, keyboard shortcuts and the keyboard map cursor.
 * `mapInputDevices` (src/adapters/input) implements it and `main.ts` hands it in; the application never imports src/adapters/input.
 */
export interface MapInputDevices {
  /** Touch and mouse on the map canvas. Returns the touch input's pinch state, for `MapRenderer.setTouchHandler`. */
  installPointer(
    canvas: HTMLCanvasElement,
    camera: Camera,
    callbacks: InputCallbacks,
    options: { readonly canInteract: () => boolean },
  ): PinchState;
  installKeyboardShortcuts(target: Document, callbacks: KeyboardShortcutCallbacks, options?: KeyboardShortcutOptions): void;
  installKeyboardMapCursor(deps: KeyboardMapCursorDeps): KeyboardMapCursor;
}
