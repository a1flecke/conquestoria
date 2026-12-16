/**
 * Narrow ports the composition root depends on.
 *
 * Controllers extracted from `src/main.ts` import from this module and nothing
 * else concrete — no `RenderLoop`, no `AudioContext`, no `HTMLCanvasElement`.
 * That keeps test doubles drop-in replacements (LSP) and keeps `main.ts` the
 * only module that constructs concrete services (DIP).
 *
 * Composition-root rules: CLAUDE.md ("`src/main.ts` is a composition root only") and
 * `tests/app/architecture-boundaries.test.ts`.
 */
import type { City, CityFocus, CombatResult, GameState, HexCoord, ResourceType, SaveSlotMeta, Unit } from '@/core/types';
import type { NormalizedGameState } from '@/storage/save-state-normalization';
import type {
  NotificationCityAction,
  NotificationEntry,
  NotificationMapTarget,
  PirateNotificationReview,
} from '@/core/notification-log';
import type { CouncilCardAction, CouncilTalkLevel } from '@/core/types/council';
import type { DiplomaticAction, SettlementTerm, TreatyType, WarGoalKind } from '@/core/types/diplomacy';
import type { CommerceResourcePolicy } from '@/core/types/commerce';
import type { RouteControlAction } from '@/systems/trade-route-lifecycle';
import type { EspionagePanelCallbacks } from '@/app/view-models/espionage-panel-model';
import type { NetworkPanelCallbacks, NetworkPanelModel } from '@/app/view-models/network-panel-model';
import type { NetworkPlanDefinitionId } from '@/core/autonomy-state';
import type { DonateCheck } from '@/systems/grand-contest-actions';
import type { GrandContestPanelView } from '@/systems/grand-contest-presentation';
import type { PirateFocusTarget, PirateWatersPresentation } from '@/systems/pirate-presentation';
import type { PirateActionResult } from '@/systems/pirate-actions';
import type { PendingPirateHeadquartersAssault } from '@/app/map-intents/pirate-headquarters-assault';
import type { GovernancePresentation } from '@/systems/governance-presentation';
import type { GovernancePolicyId } from '@/systems/governance-types';
import type { StrategicArsenalSummaryPresentation } from '@/systems/strategic-arsenal-summary-presentation';
import type { StrategicLaunchPreviewPresentation } from '@/systems/strategic-launch-preview-presentation';
import type { DominationPanelModel } from '@/systems/domination-types';
import type { LegacyVictoryHubModel } from '@/systems/legacy-victory-presentation';
import type { LegacyActionRoute } from '@/systems/legacy-victory-definitions';
import type { BestiaryEntry } from '@/systems/beast-presentation';
import type { HallOfFameEntry } from '@/systems/great-general-hall-of-fame';
import type { GrandContestMedalCaseEntry } from '@/systems/grand-contest-presentation';
import type { EventBus } from '@/core/event-bus';
import type { NotificationSink } from '@/ui/notification-routes/notification-sink';
import type { PendingCityCaptureChoice } from '@/app/city-assault-flow';
import type { LandUnitWaterRecovery } from '@/systems/unit-water-recovery';
import type { FactionPalette } from '@/app/view-models/faction-palette';
import type { Camera } from '@/app/view-models/camera';
import type { HexHighlight } from '@/app/view-models/hex-highlight';
import type { CityBadgeSlot, CityBadgeSlotLayout } from '@/app/view-models/city-badge-slots';
import type { GeneralAbilityMoment } from '@/systems/great-general-ability-presentation';
import type { WonderVisualDefinition } from '@/systems/wonder-visual-catalog';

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
export interface GameSession {
  /** Reads the active campaign or throws before one is installed. Never cache across an await. */
  getState(): GameState;

  /** Read state from callers that can run before campaign entry. */
  getStateIfPresent(): GameState | undefined;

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

  /** Returns an unsubscribe function, matching EventBus.on's contract. */
  subscribe(listener: (state: GameState) => void): () => void;
}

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

export interface SaveRepository {
  autoSave(state: GameState): Promise<void>;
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
  importSaveFromFile(): Promise<SaveFileImportOutcome>;
  /** #1995: the device-local autosave invariant journal, oldest first. */
  readInvariantJournal(): Promise<InvariantJournalRecord[]>;
  clearInvariantJournal(): Promise<void>;
}

/**
 * #2056 B4: the sprite art the DOM panels draw (bestiary, beast banners, the city panel's production icons). The
 * renderer owns the sprite catalogs and implements this; `main.ts` hands it in, so `src/ui` never imports the renderer.
 * Every method returns null for an id with no art of that kind, and the panel keeps its emoji.
 */
export interface SpriteArt {
  /** A unit's catalogued SVG sprite, drawn in `palette`. */
  unitSvg(unitType: string, palette: FactionPalette): string | null;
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
 * #2056 B4: the map canvas as the application drives it. `RenderLoop` (src/renderer) implements it and `main.ts`
 * constructs that; controllers and the composition see only this. Each setter invalidates the canvas
 * (`.claude/rules/renderer-invalidation.md`), so a caller never asks for a repaint.
 */
export interface MapRenderer {
  readonly camera: Camera;
  setGameState(state: GameState): void;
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
  animateUnitMove(unit: Unit, path: HexCoord[], onComplete?: () => void): void;
  animateUnitSlide(unit: Unit, destination: HexCoord): void;
  animateUnitAppear(position: HexCoord): void;
  hasMovingUnit(unitId: string): boolean;
  /** A timed map effect; returns its id. The application plays only the combat flash. */
  playEffect(type: 'combat-flash', duration: number, data: { coord: HexCoord }, onComplete?: () => void): string;
  applyCombatVisual(result: CombatResult): void;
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

/** #2056 B4: the sound effects the application plays, by name (`src/audio/sfx.ts` defines each). */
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
 * #2056 B4: the game's audio as the application drives it. `AudioSystem` (src/audio) implements it and `main.ts`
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
 * `mapInputDevices` (src/input) implements it and `main.ts` hands it in; the application never imports src/input.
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

// ── Panel views (#2056 B4) ─────────────────────────────────────────────────────────────────────
// The panels the application opens, one group per controller family. The UI adapter implements
// them (`src/ui/panel-views.ts`) and `src/main.ts` hands them in, so controllers construct no DOM
// panel themselves and never import `src/ui`. The callback and option types live here, on the
// application side of the port, and the panels implement them.

export interface BestiaryPanelCallbacks {
  onClose: () => void;
  slayerNameFor: (civId: string) => string;
  /** Each beast's sprite (#2056 B4): the renderer's catalog, handed in, never imported. */
  art: SpriteArt;
}

export interface HallOfFamePanelCallbacks {
  onClose: () => void;
}

export interface WonderAtlasCallbacks {
  onViewOnMap: (coord: HexCoord, wonderId: string) => void;
  onClose: () => void;
  onOpenCity?: (cityId: string) => void;
  initialWonderId?: string;
  reducedMotion?: boolean;
  onNaturalWonderPageShown?: (wonderId: string) => void;
  onNaturalWonderPageHidden?: (wonderId: string) => void;
  onNaturalWonderReplay?: (wonderId: string) => void;
}

export interface NotificationLogPanelOptions {
  currentTurn?: number;
  onClose: () => void;
  onFocusTarget: (target: NotificationMapTarget) => void;
  onOpenCity?: (cityId: string) => void;
  onOpenWonderCity?: (action: NotificationCityAction) => void;
  onReviewPirate?: (review: PirateNotificationReview) => void;
  onMarkRead?: (notificationId: string) => void;
}

export interface CouncilPanelCallbacks {
  onClose: () => void;
  onTalkLevelChange: (level: CouncilTalkLevel) => void;
  /** Fired when the player clicks a card's action button, with that card's
   * `id` and (for a non-event-chain card) its typed `action` context. An
   * event-chain decision card (`EVENT_CHAIN_CARD_ID_PREFIX`) has no `action`
   * field — its id alone is parsed by the caller (`parseEventChainCardId`,
   * unchanged from #990). Every other card with `actionLabel` carries a
   * matching `action` (#1237: informational cards -- World Race, gold,
   * supply, research -- have neither); `createBucket` below only renders a
   * button when one of the two is present, so a card never shows a dead
   * button. */
  onCardAction?: (cardId: string, action?: CouncilCardAction) => void;
}

export interface TechPanelCallbacks {
  /**
   * Queue/reorder/remove handlers may return the post-commit {@link GameState}.
   * The controller routes these through `session.commit()`, which installs a
   * brand-new state object, so the panel must reopen from the returned value
   * rather than the reference captured at creation time (#915). Returning
   * nothing (e.g. a rejected queue-limit path) keeps the panel as-is.
   */
  onQueueResearch: (techId: string) => GameState | void;
  onMoveQueuedResearch: (fromIndex: number, toIndex: number) => GameState | void;
  onRemoveQueuedResearch: (index: number) => GameState | void;
  onClose: () => void;
}

/** Each opener replaces any open copy of its panel and returns the panel's root element. */
export interface KnowledgePanelViews {
  pacingDebug(container: HTMLElement, state: GameState): HTMLElement;
  bestiary(container: HTMLElement, entries: BestiaryEntry[], callbacks: BestiaryPanelCallbacks): HTMLElement;
  hallOfFame(
    container: HTMLElement,
    entries: HallOfFameEntry[],
    callbacks: HallOfFamePanelCallbacks,
    medals?: readonly GrandContestMedalCaseEntry[],
  ): HTMLElement;
  wonderAtlas(container: HTMLElement, state: GameState, callbacks: WonderAtlasCallbacks): HTMLElement;
  /** Builds the log detached: the caller places it. */
  notificationLog(entries: NotificationEntry[], options: NotificationLogPanelOptions): HTMLElement;
  council(container: HTMLElement, state: GameState, callbacks: CouncilPanelCallbacks): HTMLDivElement;
  tech(container: HTMLElement, state: GameState, callbacks: TechPanelCallbacks): HTMLElement;
}

export interface DiplomacyPanelCallbacks {
  onAction: (targetCivId: string, action: DiplomaticAction) => void;
  onAcceptPeaceRequest?: (requestId: string) => void;
  onRejectPeaceRequest?: (requestId: string) => void;
  onAcceptTreatyProposal?: (requestId: string) => void;
  onDeclineTreatyProposal?: (requestId: string) => void;
  onBreakTreaty?: (civId: string, treatyType: TreatyType) => void;
  onGiftGold?: (mcId: string) => void;
  onSponsorFestival?: (mcId: string) => void;
  onMinorCivReparations?: (mcId: string) => void;
  onMinorCivWarPeace?: (mcId: string, currentlyAtWar: boolean) => void;
  onSendAid?: (crisisId: string) => void;
  onDeclareWarGoal?: (targetCivId: string, kind: WarGoalKind, targetCityId?: string) => void;
  onProposeSettlement?: (targetCivId: string, terms: SettlementTerm[]) => void;
  onAcceptSettlementOffer?: (requestId: string) => void;
  onRejectSettlementOffer?: (requestId: string) => void;
  /** #1766: the player demands that an AI pull its armed units back from the player's cities. */
  onDemandWithdrawal?: (targetCivId: string) => void;
  /** #1766: the player answers an incoming withdrawal demand. */
  onAcceptWithdrawalDemand?: (requestId: string) => void;
  onRefuseWithdrawalDemand?: (requestId: string) => void;
  onClose: () => void;
  /** A minor civ id to scroll to and highlight on open (e.g. the Council's
   * "Review quest" card action) -- matches `WonderAtlasCallbacks.initialWonderId`'s
   * precedent of carrying a render-time focus target alongside the callbacks. */
  focusMinorCivId?: string;
}

export interface MarketplaceCallbacks {
  onClose: () => void;
  onSelectUnit?: (unitId: string) => void;
  /** #1502 MR05: the owner's pause / resume / cancel-and-return controls on a route row. */
  onRouteControl?: (routeId: string, action: RouteControlAction) => void;
  /** #1509 MR12: the seller's protected reserve and partner grants. */
  onSetResourcePolicy?: (policy: CommerceResourcePolicy) => void;
  /** #1512 MR15: national fuel-conservation posture. */
  onSetFuelConservation?: (policy: 'balanced' | 'conserve') => void;
}

/** The Diplomacy and Marketplace panels (`diplomacy-trade-panel-actions-controller`). */
export interface DiplomacyTradePanelViews {
  diplomacy(container: HTMLElement, state: GameState, callbacks: DiplomacyPanelCallbacks): HTMLElement;
  /** Null when the viewer has nothing to trade, so no panel opened. */
  marketplace(container: HTMLElement, state: GameState, callbacks: MarketplaceCallbacks): HTMLElement | null;
}

/**
 * The target choice for a remote-capable espionage mission (#1780). It replaced a
 * `window.prompt` that listed raw ids of every foreign city in the world.
 *
 * It renders only what it is given: the controller passes the viewer-scoped list from
 * `getRemoteMissionTargetsForViewer`, so this module never reads game state.
 */
export interface EspionageTargetOption {
  civId: string;
  civName: string;
  cityId: string;
  cityName: string;
}

export interface EspionageTargetPickerConfig {
  missionLabel: string;
  /** `empire`: one row per empire. `city`: one row per city. */
  mode: 'empire' | 'city';
  targets: readonly EspionageTargetOption[];
  onChoose: (target: EspionageTargetOption) => void;
  onCancel: () => void;
}

/** The Espionage panel and its mission-target picker (`espionage-panel-actions-controller`). */
export interface EspionagePanelViews {
  /** Builds the panel detached: the caller places it. */
  panel(state: GameState, callbacks: EspionagePanelCallbacks): HTMLDivElement;
  targetPicker(container: HTMLElement, config: EspionageTargetPickerConfig): HTMLElement;
}

export interface GrandContestPanelCallbacks {
  /** The donation contract for the viewer (`canDonateToContest`); the panel offers nothing it refuses. */
  checkDonation(amount: number): DonateCheck;
  onDonate(amount: number): void;
  onClose(): void;
}

export interface NetworkIntentPanelCallbacks {
  onAssign: (definitionId: NetworkPlanDefinitionId, cityId: string) => void;
  onHold: () => void;
  onClose: () => void;
}

export interface PirateHeadquartersAssaultPanelCallbacks {
  onConfirm(): void;
  onCancel(): void;
}

export interface PirateWatersCallbacks {
  onClose(): void;
  onSelectFaction(factionId: string): void;
  onSelectHistory?(historyId: string): void;
  onFocus(target: PirateFocusTarget): void;
  onPayTribute(factionId: string): PirateActionResult | unknown;
  onHireFlotilla(factionId: string, targetId: string): PirateActionResult | unknown;
  onOpenAssault(factionId: string): void;
}

/** The Pirate Waters, pirate-headquarters assault, Network, Network intent and Grand Contest panels
 * (`world-threat-panel-actions-controller`). */
export interface WorldThreatPanelViews {
  pirateWaters(container: HTMLElement, presentation: PirateWatersPresentation, callbacks: PirateWatersCallbacks): HTMLElement;
  pirateHeadquartersAssault(
    container: HTMLElement,
    pending: PendingPirateHeadquartersAssault,
    callbacks: PirateHeadquartersAssaultPanelCallbacks,
  ): HTMLElement;
  /** Builds the panel detached: the caller places it. */
  network(model: NetworkPanelModel, callbacks: NetworkPanelCallbacks): HTMLElement;
  /** Builds the panel detached: the caller places it. */
  networkIntent(state: GameState, ownerCivId: string, sourceUnitId: string, callbacks: NetworkIntentPanelCallbacks): HTMLElement;
  /** Replaces any open copy, which carries `GRAND_CONTEST_PANEL_ID` (`src/app/panel-dom-ids.ts`). */
  grandContest(container: HTMLElement, view: GrandContestPanelView, callbacks: GrandContestPanelCallbacks): HTMLElement;
}

export interface CityPanelCallbacks {
  /** Not a callback: the production-icon sprites (#2056 B4), the renderer's catalog handed in, never imported. */
  art: SpriteArt;
  onBuild: (cityId: string, itemId: string) => GameState | void;
  onMoveQueueItem?: (cityId: string, fromIndex: number, toIndex: number) => GameState | void;
  onRemoveQueueItem?: (cityId: string, index: number) => GameState | void;
  onOpenWonderPanel: (cityId: string) => void;
  onSetCityFocus?: (cityId: string, focus: Exclude<CityFocus, 'custom'>) => GameState | void;
  onToggleWorkedTile?: (cityId: string, coord: HexCoord, worked: boolean) => GameState | void;
  onPlaceBuilding?: (cityId: string, buildingId: string, row: number, col: number) => void;
  onClose: () => void;
  /** Called when a locked-item frustration tip fires (5 s of looking at locked items). */
  onTip?: (message: string) => void;
  onPrevCity?: () => void;
  onNextCity?: () => void;
  onUpgradeUnit?: (unitId: string) => void;
  /** Selects a unit (e.g. clicking a committed trade route row). */
  onSelectUnit?: (unitId: string) => void;
  /** #1502 MR05: the owner's pause / resume / cancel-and-return controls on a route row. */
  onRouteControl?: (routeId: string, action: RouteControlAction) => void;
  /** Opens the destination-city picker for an idle trade unit — same path as
   *  selected-unit-info.ts's Establish Route button. */
  onEstablishRoute?: (caravanId: string) => void;
  onSetIdleProduction?: (cityId: string, mode: 'gold' | 'science' | null) => GameState | void;
  onRushBuyActiveProduction?: (cityId: string) => GameState | void;
  /** #1338: place or end the light Imperial Levy on a city held by recent conquest. */
  onSetCityLevy?: (cityId: string, enabled: boolean) => GameState | void;
  onAppeaseFaction?: (cityId: string) => GameState | void;
  onConcedeToMovement?: (cityId: string) => GameState | void;
  onQuarantineCrisis?: (crisisId: string, cityId: string) => GameState | void;
  onRemedyCrisis?: (crisisId: string, cityId: string) => GameState | void;
  onEmpireContainment?: (crisisId: string) => GameState | void; // #919 MR1: Medicine-gated nationwide remedy
  onFindResources?: (
    highlights: HexCoord[],
    toasts: Array<{ message: string; type: 'info' | 'warning' }>,
  ) => void;
  /** Resolves the current human empire's pending Circular Manufacturing choice. */
  onChooseCircularManufacturingMaterial?: (material: ResourceType) => void;
  /** #545 MR4 §14 stage 1: opens the strategic-launch flow for this city's Missile Silo. */
  onPrepareStrategicLaunch?: (cityId: string) => void;
}

export type CityPanelTab = 'list' | 'districts' | 'citizens' | 'wonders';

export interface CityPanelView {
  /** The currently mounted city-panel element (replaced on each internal rerender). */
  element: HTMLElement;
  /** Re-render from a committed state, preserving the open tab. No-op once the panel is closed. */
  update(state: GameState): void;
  /** Remove the panel. The caller owns any subscription lifecycle. */
  close(): void;
}

export interface CityOverviewPanelCallbacks {
  onOpenCity: (cityId: string) => void;
  onFocusCity?: (cityId: string) => void;
  onAppeaseFaction: (cityId: string) => void;
  onConcedeToMovement: (cityId: string) => void;
  onClose: () => void;
}

export interface StrategicLaunchFlowCallbacks {
  /** Drives the map overlay -- called with a non-null presentation the moment
   * a target is selected (stage 2), and with null on advancing to stage 3,
   * cancelling, or closing. */
  onSetPreview: (presentation: StrategicLaunchPreviewPresentation | null) => void;
  onConfirmLaunch: (targetCityId: string) => void;
  onClose: () => void;
}

export interface UnitStackPanelCallbacks {
  onSelectUnit: (unitId: string) => void;
  onOpenCity?: (cityId: string) => void;
  onClose?: () => void;
}

export interface UnitStackPanelOptions {
  selectedUnitId?: string | null;
}

export interface DominationPanelCallbacks {
  onClose(): void;
  onOpenDiplomacy(): void;
  onOpenCity(cityId: string): void;
  onOpenEspionage(): void;
  onOpenTech?: () => void;
  onOpenLegacyRoute?: (route: LegacyActionRoute) => void;
}

export interface VictoryProgressSection {
  readonly title: string;
  readonly subtitle: string;
  readonly rows: readonly { label: string; status: string }[];
}

export interface WonderPanelCallbacks {
  onStartBuild: (cityId: string, wonderId: string) => void;
  onClose: () => void;
}

/** The city panel and the panels reached from it or from the city/empire toolbar (`city-panel-actions-controller`):
 * City overview, Governance, Strategic arsenal, Strategic launch, Unit stack, Victory progress and Wonder. */
export interface CityPanelViews {
  overview(container: HTMLElement, state: GameState, callbacks: CityOverviewPanelCallbacks): HTMLDivElement;
  /** Opens the city panel, or re-targets `sharedView` (the one already open) at `city`. */
  cityPanel(
    container: HTMLElement,
    city: City,
    state: GameState,
    callbacks: CityPanelCallbacks,
    initialTab?: CityPanelTab,
    sharedView?: CityPanelView,
  ): CityPanelView;
  governance(
    container: HTMLElement,
    presentation: GovernancePresentation,
    onTogglePolicy: (policyId: GovernancePolicyId, enabled: boolean) => void,
    onToggleGovernor: (cityId: string, assign: boolean) => void,
    onMoveGovernor: (fromCityId: string, toCityId: string) => void,
    onClose: () => void,
  ): HTMLElement;
  strategicArsenal(container: HTMLElement, presentation: StrategicArsenalSummaryPresentation, onClose: () => void): HTMLElement;
  strategicLaunch(container: HTMLElement, state: GameState, actorCivId: string, callbacks: StrategicLaunchFlowCallbacks): HTMLElement;
  unitStack(
    container: HTMLElement,
    state: GameState,
    coord: HexCoord,
    unitIds: string[],
    callbacks: UnitStackPanelCallbacks,
    options?: UnitStackPanelOptions,
  ): void;
  /** Builds the panel detached: the caller places it. */
  victoryProgress(
    model: DominationPanelModel,
    callbacks: DominationPanelCallbacks,
    additionalProgress?: VictoryProgressSection,
    legacyHub?: LegacyVictoryHubModel,
  ): HTMLElement;
  wonder(container: HTMLElement, state: GameState, cityId: string, callbacks: WonderPanelCallbacks): HTMLElement;
}

export interface EndTurnWarningUnit {
  unitId: string;
  label: string;
  positionLabel: string;
  health?: number;
}

export interface EndTurnWarningConfig {
  unmovedUnits: EndTurnWarningUnit[];
  onGoToUnit: (unitId: string) => void;
  onEndTurnAnyway: () => void;
  onCancel: () => void;
}

export interface UnitDeleteConfirmationConfig {
  unitName: string;
  /** Overrides the default `Delete ${unitName}?` title — use for non-destructive but
   * final actions (e.g. a missionary consumed by a successful preach) so the framing
   * doesn't read as a warning about an accidental/destructive action. */
  title?: string;
  bodyText?: string;
  /** Overrides the default "Delete Unit" confirm-button label — pair with `hideCancel`
   * for actions where the removal already happened and this panel is acknowledging it,
   * not gating it. */
  confirmLabel?: string;
  /** Hides the Cancel button — use when the unit removal already occurred (e.g. a
   * missionary consumed by its own last preach charge) so there is nothing left to
   * cancel; onConfirm becomes the single "OK" dismissal. */
  hideCancel?: boolean;
  /** 'danger' (default) is the destructive-action red styling. 'neutral' swaps the title
   * color and the confirm button to a calm, non-alarming palette — use for acknowledgment
   * dialogs (like a missionary consumed by a successful preach) where nothing bad
   * happened; a red "OK" button after good news reads as a warning to younger players. */
  tone?: 'danger' | 'neutral';
  onConfirm: () => void;
  onCancel: () => void;
}

/** The decision modals of the unit turn (`unit-turn-flow`, `player-unit-actions`): the unmoved-units warning at
 * End Turn and the delete / consumed-unit confirmation. */
export interface UnitTurnPanelViews {
  endTurnWarning(container: HTMLElement, config: EndTurnWarningConfig): HTMLElement;
  unitDeleteConfirmation(container: HTMLElement, config: UnitDeleteConfirmationConfig): HTMLElement;
}

export interface PanelViews {
  /** The pacing-debug overlay, Bestiary, Hall of Fame, Wonder atlas, Notification log, Council and Tech panels. */
  readonly knowledge: KnowledgePanelViews;
  readonly diplomacyTrade: DiplomacyTradePanelViews;
  readonly espionage: EspionagePanelViews;
  readonly worldThreat: WorldThreatPanelViews;
  readonly city: CityPanelViews;
  readonly unitTurn: UnitTurnPanelViews;
}
