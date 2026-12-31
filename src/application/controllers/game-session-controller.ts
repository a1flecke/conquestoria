import { requireIndex } from '@/kernel/record-entry';
/**
 * Owns app startup and the main game loop's one-time setup: `init`,
 * `createUI`, `startGame`, the `inputInitialized` construct-once guard, and
 * the window resize listener (#787 phase 10).
 *
 * `router`, `notifier`, and several sibling controllers are constructed
 * elsewhere in `main.ts` with forward-reference cycles this controller sits
 * inside (`createUI`'s callbacks call `router.open(...)` before `router`
 * itself is assigned; `init()` constructs the real `Notifier` and must
 * publish it back to every other main.ts-local consumer that already holds
 * a lazy getter for it). Both are resolved with `main.ts`'s existing
 * deferred-but-eager pattern: `router` arrives as a thin wrapper closing
 * over the outer `let`, and `notifier` is published back via `setNotifier`
 * rather than this controller owning the binding itself (main.ts keeps
 * that `let`, matching Phase 10b's decision to defer the rest of the
 * composition-root move).
 *
 * Pure `@/systems/*` and `@/core/*` helpers are imported directly. Every
 * adapter (UI, platform, renderer, input, storage, audio) arrives as a dep
 * behind a port (#2056 B4), as do sibling controllers and the main.ts-local
 * functions this phase does NOT move.
 */
import type { EventBus } from '@/kernel/event-bus';
import type { AdvisorSystem } from '@/application/advisor-system';
import type { GameAudio, GameSession, InputCallbacks, MapInputDevices, MapRenderer, Notifier, SaveFileExportOutcome, SaveRepository, SelectionStore } from '@/application/ports';
import type { PanelViews, VictoryProgressSection } from '@/application/panel-views-port';
import type { GameShellOutliner } from '@/application/game-shell-panel-views';
import type { PanelHost } from '@/application/panel-host';
import type { PanelRouter } from '@/application/panel-router';
import type { UserSettingsStore } from '@/application/user-settings-store';
import type { TurnFlowController } from '@/application/controllers/turn-flow-controller';
import type { MapInteractionController } from '@/application/controllers/map-interaction-controller';
import type { SelectionController } from '@/application/controllers/selection-controller';
import type { HudController } from '@/application/controllers/hud-controller';
import type { CampaignEntryController } from '@/application/controllers/campaign-entry-controller';
import type { CeremonyCoordinator } from '@/application/controllers/ceremony-coordinator';
import type { City, GameState, HexCoord } from '@/core/types';
import { RoundPresentationGate } from '@/application/presentation/round-presentation-gate';
import { hexToPixel } from '@/kernel/hex-utils';
import { dispatchPlayerEmpireActionCommand } from './command-empire-action-dispatch';
import { dispatchPlayerUnitActionCommand } from './command-unit-action-dispatch';
import { installGlobalShortcuts } from '@/application/global-shortcuts';
import { reportHandledFailure } from '@/application/diagnostics-journal';
import {
  requireMajorCiv,
  resolveChallengeForCiv,
  resolveOpponentChallenge,
} from '@/domain/civs';
import { resolveSuperweaponsFlag } from '@/domain/superweapons';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import type { RenderAssetDemand } from '@/application/view-models/map-render-view.types';

/** The narrow slice of `MapRenderer` this controller needs. */
export type GameSessionRenderer = Pick<MapRenderer, 'setRenderView' | 'setTouchHandler' | 'start' | 'resizeCanvas' | 'toggleSupplyOverlay' | 'isSupplyOverlayEnabled' | 'setKeyboardCursor' | 'visibleHexCopies' | 'cityBadgeSlots'> & {
  readonly camera: MapRenderer['camera'];
};

/** The narrow slice of `GameAudio` this controller needs. */
export type GameSessionAudio = Pick<
  GameAudio,
  'start' | 'setMasterVolume' | 'routeSoundEffects' | 'playCue' | 'setMusicVolume' | 'setSfxVolume'
  | 'setStingerVolume' | 'setMusicEnabled' | 'setSfxEnabled' | 'setStingerEnabled' | 'playNotificationStinger'
>;

/** What the dev harness may do to enter a campaign; every capability is the controller's own. */
export interface GameSessionDevHarnessContext {
  readonly session: GameSession;
  readonly bus: EventBus;
  readonly uiLayer: HTMLElement;
  readonly getElementById: (id: string) => HTMLElement | null;
  readonly loadAutosave: SaveRepository['loadMostRecentAutoSaveEntry'];
  readonly enterCampaign: (state: GameState, title: string) => Promise<void>;
  readonly enterSoloCampaign: (state: GameState) => Promise<void>;
  readonly centerOn: (coord: HexCoord) => void;
  readonly selectUnit: (unitId: string) => void;
  readonly getVisibleHexCopies: MapRenderer['visibleHexCopies'];
  readonly getCityBadgeSlots: MapRenderer['cityBadgeSlots'];
}

/** A campaign the harness entered; `victoryProgress` adds a scenario's own section to the Victory panel. */
export interface GameSessionDevEntry {
  readonly victoryProgress?: GameSessionController['getVictoryProgressSection'];
}

/**
 * The developer and browser-test entries (#846 scenarios, the e2e autosave), implemented in
 * `src/adapters/devtools/e2e-dev-harness.ts` and injected by `main.ts` so this controller never imports test code
 * (#2056 B4). Resolves to `undefined` when the page asked for neither.
 */
export interface GameSessionDevHarness {
  enterRequestedCampaign(ctx: GameSessionDevHarnessContext, search: string): Promise<GameSessionDevEntry | undefined>;
}

export interface GameSessionController {
  init(): Promise<void>;
  createUI(): void;
  startGame(): Promise<void>;
  closeOutliner(): void;
  getVictoryProgressSection(state: GameState, viewerId: string): VictoryProgressSection | undefined;
}

export interface GameSessionControllerDeps {
  readonly session: GameSession;
  readonly saves: SaveRepository;
  readonly selection: SelectionStore;
  readonly renderLoop: GameSessionRenderer;
  /** #2056 B4 / #2472: starts loading viewer-authorized map art (`warmCampaignAssets`, from `main.ts`). */
  readonly warmMapAssets: (demand: RenderAssetDemand) => Promise<void>;
  /** Optional shared-cache projector for warmup demand; falls back to `projectMapRenderView`. */
  readonly projectRenderAssetDemand?: (state: GameState) => RenderAssetDemand;
  /** #2056 B4: touch, mouse and keyboard on the map, from `main.ts`. */
  readonly inputDevices: MapInputDevices;
  readonly panelViews: Pick<PanelViews, 'shell'>;
  /** #2056 B4: the platform's one-time startup (offline service worker, desktop menu), from `main.ts`. Never rejects. */
  readonly initializePlatform: () => Promise<void>;
  readonly audio: GameSessionAudio;
  readonly bus: EventBus;
  readonly canvas: HTMLCanvasElement;
  readonly uiLayer: HTMLDivElement;
  readonly documentRef: Document;
  readonly host: Pick<PanelHost, 'isInteractionBlocked'>;
  /** Lazy wrapper over the outer `let router` -- see file docblock. */
  readonly router: PanelRouter;
  readonly roundPresentationGate: RoundPresentationGate;
  readonly advisorSystem: Pick<AdvisorSystem, 'check'>;
  readonly userSettingsStore: Pick<UserSettingsStore, 'getMasterVolume' | 'setMasterVolume' | 'refresh'>;
  readonly turnFlow: Pick<
    TurnFlowController,
    'centerOnCurrentPlayer' | 'maybeShowCouncilInterrupt' | 'endTurn' | 'followEndTurns'
    | 'emitCurrentPlayerAudioSnapshot' | 'showRequiredChoicesIfNeeded'
  >;
  readonly mapInteraction: Pick<MapInteractionController, 'handleHexTap' | 'handleHexLongPress'>;
  readonly selectionController: Pick<SelectionController, 'selectNextUnit' | 'selectUnit'>;
  readonly hud: HudController;
  readonly campaignEntry: Pick<CampaignEntryController, 'showStartSavePanel' | 'showGameModeSelection' | 'enterCampaignForE2E' | 'enterCampaign'>;
  /** #993: `startGame()` clears any previous game's ceremony/victory backlog before presenting this `GameState` -- see its own call site comment. */
  readonly ceremonies: Pick<CeremonyCoordinator, 'clearForNewGame'>;
  readonly getElementById: (id: string) => HTMLElement | null;
  readonly showNotification: (message: string, type?: 'info' | 'success' | 'warning') => void;
  /** Phase 13's future home -- passed as a dep until `PlayerActionController` exists. */
  readonly foundCityAction: () => void;
  /** Phase 10b's future home -- passed as a dep until it gets a controller. */
  readonly maybeShowPendingHoardChoice: () => void;
  /** #544 MR3: mirrors maybeShowPendingHoardChoice's shape/call site exactly. */
  readonly maybeShowPendingGeneralChoice: () => void;
  /**
   * Installs a state the notifier derived by appending to the log or the hot-seat handoff queue
   * (#1996). Wired by `bootstrap.ts` to the `presentation-bookkeeping` silent write.
   */
  readonly recordNotificationBookkeeping: (next: GameState) => void;
  /** Publishes the `Notifier` `init()` constructs back to main.ts's own `let notifier`. */
  readonly setNotifier: (notifier: Notifier) => void;
  readonly focusNotificationTarget: (target: Parameters<Notifier['toast']>[2]) => void;
  readonly openCityPanelForCity?: (city: City) => void;
  /** #1997: export the local diagnostics bundle (save + journal + build ID). */
  readonly exportDiagnostics?: () => Promise<SaveFileExportOutcome>;
  /** Absent in production builds; see `GameSessionDevHarness`. */
  readonly devHarness?: () => Promise<GameSessionDevHarness>;
}

export function createGameSessionController(deps: GameSessionControllerDeps): GameSessionController {
  const views = deps.panelViews.shell;
  let inputInitialized = false;
  let pauseMenuGeneration = 0;
  let projectScenarioProgress: GameSessionController['getVictoryProgressSection'] | undefined;
  let lastPublishedState: GameState | undefined;
  const outlinerState: {
    outliner: GameShellOutliner | undefined;
    subscriptionInstalled: boolean;
    viewer: string | undefined;
    campaignKey: string | undefined;
  } = {
    outliner: undefined,
    subscriptionInstalled: false,
    viewer: undefined,
    campaignKey: undefined,
  };

  function toggleDesktopOutliner(): boolean {
    if (!outlinerState.outliner) return false;
    return outlinerState.outliner.toggle(deps.session.getState());
  }

  function createUI(): void {
    views.gameShell(deps.uiLayer, {
      onOpenCouncil: () => deps.router.open('council'),
      onOpenTech: () => deps.router.open('tech'),
      onOpenCity: () => deps.router.open('city-overview'),
      onOpenEspionage: () => deps.router.open('espionage'),
      onOpenDiplomacy: () => deps.router.open('diplomacy'),
      onOpenMarketplace: () => deps.router.open('marketplace'),
      onEndTurn: () => deps.turnFlow.endTurn(),
      followEndTurns: show => deps.turnFlow.followEndTurns(show),
      onNextUnit: () => deps.selectionController.selectNextUnit(),
      onOpenNotificationLog: () => deps.router.toggle('notification-log'),
      onOpenPirateWaters: () => deps.router.open('pirate-waters'),
      onToggleIconLegend: () => {
        const existing = deps.getElementById('icon-legend');
        const legendButton = deps.getElementById('btn-icon-legend');
        if (existing && existing.style.display !== 'none') {
          // Already visible — hide it
          existing.style.display = 'none';
          legendButton?.setAttribute('aria-expanded', 'false');
          return;
        }
        // Stale or absent — remove old, rebuild fresh with current techs
        existing?.remove();
        const viewerTechs = new Set<string>(
          deps.session.getState().civilizations[deps.session.getState().currentPlayer]?.techState.completed ?? []
        );
        const overlay = views.iconLegend(viewerTechs);
        deps.uiLayer.appendChild(overlay);
        legendButton?.setAttribute('aria-expanded', 'true');
      },
      onOpenWonderAtlas: () => deps.router.open('wonder-atlas'),
      onOpenVictoryProgress: () => deps.router.open('victory-progress'),
      onOpenHallOfFame: () => deps.router.open('hall-of-fame'),
      supplyOverlayEnabled: deps.renderLoop.isSupplyOverlayEnabled(),
      onToggleSupplyOverlay: () => deps.renderLoop.toggleSupplyOverlay(),
      outlinerOpen: false,
      onToggleOutliner: () => toggleDesktopOutliner(),
      onSelectOutlinerCity: (cityId, position) => {
        deps.renderLoop.camera.centerOn(position);
        const state = deps.session.getState();
        if (cityId in state.cities && requireIndex(state.cities, cityId).owner === state.currentPlayer) {
          deps.openCityPanelForCity?.(requireIndex(state.cities, cityId));
        }
      },
      onSelectOutlinerUnit: (unitId) => {
        const state = deps.session.getState();
        const unit = state.units[unitId];
        if (!unit || unit.owner !== state.currentPlayer) return;
        deps.selectionController.selectUnit(unitId);
        deps.renderLoop.camera.centerOn(unit.position);
      },
      onOutlinerReady: outliner => {
        outlinerState.outliner = outliner;
      },
      onMapInsetsChange: (bottom, right) => deps.hud.setMapViewportInsets(bottom, right),
      onOpenMenu: () => {
        const openingState = deps.session.getState();
        const menuGeneration = ++pauseMenuGeneration;
        const openingViewerId = openingState.currentPlayer;
        const openingPlaythroughId = openingState.playthroughId;
        const isPauseMenuCurrent = (): boolean => {
          if (pauseMenuGeneration !== menuGeneration) return false;
          const live = deps.session.getStateIfPresent();
          return Boolean(
            live
              && live.currentPlayer === openingViewerId
              && live.playthroughId === openingPlaythroughId,
          );
        };
        views.pauseMenu(deps.uiLayer, {
          saveStorage: deps.saves,
          turn: openingState.turn,
          civName: requireMajorCiv(openingState.civilizations, openingViewerId, 'open menu').name,
          onResume: () => {},
          onSave: async (slotId, name) => {
            if (!isPauseMenuCurrent()) return;
            await deps.saves.saveGame(slotId, name, deps.session.getState());
            if (!isPauseMenuCurrent()) return;
            deps.showNotification('Game saved.', 'info');
          },
          onNewGame: () => {
            if (!isPauseMenuCurrent()) return;
            deps.campaignEntry.showGameModeSelection();
          },
          autoSave: async () => {
            if (!isPauseMenuCurrent()) return;
            await deps.saves.autoSave(deps.session.getState());
          },
          saveHealth: {
            readJournal: () => deps.saves.readInvariantJournal(),
            clearJournal: () => deps.saves.clearInvariantJournal(),
          },
          onExportDiagnostics: deps.exportDiagnostics
            ? async () => {
              if (!isPauseMenuCurrent()) return { status: 'cancelled' };
              const result = await deps.exportDiagnostics!();
              if (!isPauseMenuCurrent()) return result;
              if (result.status === 'success') {
                deps.showNotification('Diagnostics exported.', 'info');
              } else if (result.status === 'error') {
                deps.showNotification(result.message, 'warning');
              }
              return result;
            }
            : undefined,
          onOpenBestiary: () => {
            if (!isPauseMenuCurrent()) return;
            deps.router.open('bestiary');
          },
          opponentChallenge: resolveOpponentChallenge(openingState),
          pendingOpponentChallenge: openingState.pendingOpponentChallenge,
          onOpponentChallengeChange: (challenge) => {
            if (!isPauseMenuCurrent()) return;
            dispatchPlayerEmpireActionCommand(deps, {
              action: { kind: 'set-pending-challenge', scope: 'opponent', challenge },
            });
          },
          personalChallenge: resolveChallengeForCiv(openingState, openingViewerId),
          pendingPersonalChallenge: openingState.civilizations[openingViewerId]?.pendingChallenge,
          onPersonalChallengeChange: (challenge) => {
            if (!isPauseMenuCurrent()) return;
            dispatchPlayerEmpireActionCommand(deps, {
              action: { kind: 'set-pending-challenge', scope: 'personal', challenge },
            });
          },
          // Spec 3: per-channel audio settings
          audioSettings: {
            masterVolume:   deps.userSettingsStore.getMasterVolume(),   // tracked in memory across menu reopens
            musicVolume:    openingState.settings.musicVolume,
            sfxVolume:      openingState.settings.sfxVolume,
            stingerVolume:  openingState.settings.stingerVolume  ?? 1.0,
            musicEnabled:   openingState.settings.musicEnabled,
            soundEnabled:   openingState.settings.soundEnabled,
            stingerEnabled: openingState.settings.stingerEnabled ?? true,
          },
          onAudioSettingChange: (key, value) => {
            if (!isPauseMenuCurrent()) return;
            // Apply to audio system immediately — no restart needed
            switch (key) {
              case 'masterVolume':
                deps.userSettingsStore.setMasterVolume(value as number);
                deps.audio.setMasterVolume(value as number);
                return; // master not in GameSettings — skip the settings write below
              case 'musicVolume':    deps.audio.setMusicVolume(value as number);   break;
              case 'sfxVolume':      deps.audio.setSfxVolume(value as number);     break;
              case 'stingerVolume':  deps.audio.setStingerVolume(value as number); break;
              case 'musicEnabled':   deps.audio.setMusicEnabled(value as boolean); break;
              case 'soundEnabled':   deps.audio.setSfxEnabled(value as boolean);   break;
              case 'stingerEnabled': deps.audio.setStingerEnabled(value as boolean); break;
            }
            // Persist all non-master settings to GameSettings (saved on next save).
            // #1199: publish through the session. Writing a nested settings field in
            // place is not a write — subscribers were never told it changed.
            deps.session.update(state => ({
              ...state,
              settings: { ...state.settings, [key]: value },
            }));
          },
          // #544 MR2: end-turn supply-warning delivery filter
          supplyWarningPreference: openingState.settings.supplyWarningPreference ?? 'all',
          onChangeSupplyWarningPreference: (preference) => {
            if (!isPauseMenuCurrent()) return;
            const state = deps.session.getState();
            deps.session.commit({
              ...state,
              settings: { ...state.settings, supplyWarningPreference: preference },
            });
          },
          // #545 MR7: mid-game superweapons toggle
          superweaponsPreference: resolveSuperweaponsFlag(openingState.settings),
          onChangeSuperweaponsPreference: (preference) => {
            if (!isPauseMenuCurrent()) return;
            // Publishes: the HUD's strategic-arsenal button is gated on this flag (#1015).
            dispatchPlayerEmpireActionCommand(deps, {
              action: { kind: 'set-superweapons-setting', preference },
            });
          },
        });
      },
    });

    if (!outlinerState.subscriptionInstalled) {
      deps.session.subscribe(next => {
        const nextCampaignKey = next.playthroughId ?? next.gameId ?? '';
        const viewerChanged = outlinerState.viewer !== undefined && next.currentPlayer !== outlinerState.viewer;
        const campaignChanged = outlinerState.campaignKey !== undefined && nextCampaignKey !== outlinerState.campaignKey;
        if (viewerChanged || campaignChanged) {
          outlinerState.viewer = next.currentPlayer;
          outlinerState.campaignKey = nextCampaignKey;
          outlinerState.outliner?.close();
          return;
        }
        outlinerState.viewer = next.currentPlayer;
        outlinerState.campaignKey = nextCampaignKey;
        if (outlinerState.outliner?.isOpen()) {
          outlinerState.outliner.render(next);
        }
      });
      outlinerState.subscriptionInstalled = true;
    }

    deps.hud.placeAirDefenseButton();
  }

  function startGame(): Promise<void> {
    // #993: this is the single choke point every "begin actively presenting
    // this GameState" path funnels through -- a brand-new game, a loaded
    // save, and hot-seat re-entry into the next player's turn all call this.
    // A ceremony (or victory) backlog left mid-flight by whatever was on
    // screen before this call must never resurface once this GameState takes
    // over the UI -- see ceremony-coordinator.ts's own docblock for the
    // confirmed bug this closes (neither the victory panel's nor the pause
    // menu's "New Game" ever cleared it before this).
    deps.ceremonies.clearForNewGame();
    deps.hud.ensureDrawerMounted();

    // Warm viewer-authorized map art without blocking: the map draws emoji and flat colours while it loads.
    const liveState = deps.session.getState();
    const assetDemand = deps.projectRenderAssetDemand
      ? deps.projectRenderAssetDemand(liveState)
      : projectMapRenderView(liveState).assetDemand;
    const spritesReady = deps.warmMapAssets(assetDemand);

    // Set the wrapping zoom floor before centering. A bounded map has no repeated copies.
    const { map } = deps.session.getState();
    const camera = deps.renderLoop.camera;
    const wrapSpan = map.wrapsHorizontally ? hexToPixel({ q: map.width, r: 0 }, camera.hexSize).x : undefined;
    camera.setMinZoomForMap(wrapSpan);
    deps.turnFlow.centerOnCurrentPlayer();

    // #1199: publish the brand-new/loaded state through the session, never a
    // controller hand-push. bootstrap.ts subscribes the renderer (then the HUD)
    // before startGame can run, so this is the same renderer-before-HUD refresh.
    deps.session.commit(deps.session.getState());
    lastPublishedState = deps.session.getState();
    deps.saves.prepareEmergencySaveSync(lastPublishedState);
    deps.turnFlow.maybeShowCouncilInterrupt();
    deps.maybeShowPendingHoardChoice();
    deps.maybeShowPendingGeneralChoice();

    // Auto-save immediately so closing before turn 1 doesn't lose the game
    deps.saves.autoSave(deps.session.getState()).catch(() => {});

    // Input (only set up once)
    if (!inputInitialized) {
      // #2458 (M1.4): track only published commits (`commit`/`update`, never `unpublished.adopt`)
      // and pre-warm deterministic tile-index metadata ahead of tab suspension.
      deps.session.subscribe(next => {
        lastPublishedState = next;
        deps.saves.prepareEmergencySaveSync(next);
      });

      // #1692 + #1881 + #2458 (M1.4): on `visibilitychange` (hidden) and `pagehide`, synchronously
      // capture a compressed emergency capsule for the latest published committed state without
      // waiting for promises (never persisting an unpublished partial round or veiled handoff),
      // while also requesting the durable IndexedDB autosave. Record any failures and surface a
      // truthful recovery warning when the player returns.
      type BackgroundSaveState =
        | { readonly kind: 'idle' }
        | { readonly kind: 'requested'; readonly state: GameState }
        | { readonly kind: 'failed-hidden'; readonly playthroughId: string | undefined; readonly emergencyCaptured: boolean };
      let backgroundSave: BackgroundSaveState = { kind: 'idle' };
      let lastEmergencyCapturedState: GameState | undefined;
      let pendingEmergencyWarning: { readonly playthroughId: string | undefined; readonly message: string } | null = null;

      const selectCommittedStateForSuspension = (): GameState | undefined => {
        if (deps.roundPresentationGate.isSuppressed()) return undefined;
        const live = deps.session.getStateIfPresent();
        if (!live || !lastPublishedState) return undefined;
        if (
          live.playthroughId !== lastPublishedState.playthroughId
          || live.turn !== lastPublishedState.turn
          || live.commandSequence !== lastPublishedState.commandSequence
          || live.currentPlayer !== lastPublishedState.currentPlayer
        ) {
          return undefined;
        }
        return lastPublishedState;
      };

      const saveInBackground = (reason: 'hidden' | 'pagehide'): void => {
        const state = selectCommittedStateForSuspension();
        if (!state) return;

        let emergencyCaptured = lastEmergencyCapturedState === state;
        if (!emergencyCaptured) {
          const syncOutcome = deps.saves.saveEmergencyCapsuleSync(state);
          if (syncOutcome.ok) {
            lastEmergencyCapturedState = state;
            emergencyCaptured = true;
            pendingEmergencyWarning = null;
          } else {
            reportHandledFailure(
              new Error(`${syncOutcome.code}: ${syncOutcome.message}`),
              `background-emergency-save:${reason}`,
              'save-failure',
            );
            if (reason === 'hidden') {
              pendingEmergencyWarning = {
                playthroughId: state.playthroughId,
                message: 'Emergency backup could not be written while the game was in the background. Save your game from the menu.',
              };
            }
          }
        }

        if (backgroundSave.kind === 'requested' && backgroundSave.state === state) return;
        backgroundSave = { kind: 'requested', state };
        deps.saves.autoSave(state).then(() => {
          if (pendingEmergencyWarning && pendingEmergencyWarning.playthroughId === state.playthroughId) {
            pendingEmergencyWarning = null;
          }
        }).catch((error: unknown) => {
          console.warn(`[save] background autosave (${reason}) failed:`, error instanceof Error ? error.message : error);
          if (backgroundSave.kind === 'requested' && backgroundSave.state === state) {
            backgroundSave = reason === 'hidden'
              ? { kind: 'failed-hidden', playthroughId: state.playthroughId, emergencyCaptured }
              : { kind: 'idle' };
          }
        });
      };
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          saveInBackground('hidden');
        } else if (backgroundSave.kind === 'failed-hidden') {
          const failedPlaythroughId = backgroundSave.playthroughId;
          const emergencyCaptured = backgroundSave.emergencyCaptured;
          backgroundSave = { kind: 'idle' };
          pendingEmergencyWarning = null;
          if (!deps.roundPresentationGate.isSuppressed()) {
            const liveState = deps.session.getStateIfPresent();
            if (liveState && failedPlaythroughId === liveState.playthroughId) {
              const warning = emergencyCaptured
                ? 'Progress could not be saved to browser storage in the background, but an emergency backup was captured. Save your game from the menu.'
                : 'Progress could not be saved while the game was in the background. Save your game from the menu.';
              deps.showNotification(warning, 'warning');
            }
          }
        } else if (pendingEmergencyWarning) {
          const warning = pendingEmergencyWarning;
          pendingEmergencyWarning = null;
          if (!deps.roundPresentationGate.isSuppressed()) {
            const liveState = deps.session.getStateIfPresent();
            if (liveState && warning.playthroughId === liveState.playthroughId) {
              deps.showNotification(warning.message, 'warning');
            }
          }
        }
      });
      window.addEventListener('pagehide', () => saveInBackground('pagehide'));
      deps.canvas.addEventListener('pointerdown', () => { if (deps.hud.isDrawerOpen()) deps.hud.closeDrawer(); });

      const callbacks: InputCallbacks = {
        onHexTap: deps.mapInteraction.handleHexTap,
        onHexLongPress: deps.mapInteraction.handleHexLongPress,
      };
      const pinch = deps.inputDevices.installPointer(deps.canvas, deps.renderLoop.camera, callbacks, {
        canInteract: () => !deps.host.isInteractionBlocked(),
      });
      deps.renderLoop.setTouchHandler(pinch);
      deps.inputDevices.installKeyboardShortcuts(deps.documentRef, {
        onOpenCouncil: () => deps.router.open('council'),
        onOpenTech: () => deps.router.open('tech'),
        onEndTurn: () => { void deps.turnFlow.endTurn(); },
        getSelectedUnitId: () => deps.selection.getSelectedUnitId(),
        onCenterUnit: () => {
          const selectedUnitId = deps.selection.getSelectedUnitId();
          if (!selectedUnitId) return;
          const unit = deps.session.getState().units[selectedUnitId];
          if (unit) deps.renderLoop.camera.centerOn(unit.position);
        },
        onFortify: () => {
          const selectedUnitId = deps.selection.getSelectedUnitId();
          if (!selectedUnitId) return;
          const unit = deps.session.getState().units[selectedUnitId];
          if (!unit || unit.hasActed || unit.owner !== deps.session.getState().currentPlayer) return;
          const nextFortified = !unit.isFortified;
          const result = dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
            action: { kind: 'fortify', unitId: selectedUnitId, fortified: nextFortified },
          });
          if (!result.ok) return;
          deps.showNotification(
            nextFortified ? 'Unit fortified. +25% defense until unfortified or moved.' : 'Unit unfortified.',
            'info',
          );
          deps.selectionController.selectUnit(selectedUnitId);
        },
        onSettle: () => {
          const selectedUnitId = deps.selection.getSelectedUnitId();
          if (!selectedUnitId) return;
          const state = deps.session.getState();
          const unit = state.units[selectedUnitId];
          if (!unit || unit.type !== 'settler' || unit.owner !== state.currentPlayer) return;
          deps.foundCityAction();
        },
        onNextUnit: () => deps.selectionController.selectNextUnit(),
        onToggleOutliner: () => { toggleDesktopOutliner(); },
        onStartJourney: () => {
          const selectedUnitId = deps.selection.getSelectedUnitId();
          if (!selectedUnitId) return;
          const state = deps.session.getState();
          const unit = state.units[selectedUnitId];
          if (!unit || unit.owner !== state.currentPlayer) return;
          deps.selection.setPendingIntent({ kind: 'journey', unitId: selectedUnitId });
          deps.showNotification('Tap a destination for this unit. Press Escape to cancel.', 'info');
        },
      }, {
        canHandle: () => !deps.host.isInteractionBlocked(),
      });
      // #1459: keyboard access to the map. Enter reuses the pointer's tap path.
      const cursorStatus = views.keyboardCursorStatus(deps.uiLayer);
      const mapCursor = deps.inputDevices.installKeyboardMapCursor({
        target: deps.documentRef,
        getState: () => deps.session.getState(),
        getSelectedUnitId: () => deps.selection.getSelectedUnitId(),
        getViewCenter: () => deps.renderLoop.camera.screenToHex(deps.renderLoop.camera.width / 2, deps.renderLoop.camera.height / 2),
        isInteractionBlocked: () => deps.host.isInteractionBlocked(),
        onTap: coord => deps.mapInteraction.handleHexTap(coord),
        onCursorChange: coord => {
          deps.renderLoop.setKeyboardCursor(coord);
          if (coord === null) {
            cursorStatus.hide();
          } else if (!deps.renderLoop.camera.isHexVisible(coord)) {
            deps.renderLoop.camera.centerOn(coord);
          }
        },
        announce: text => cursorStatus.announce(text),
      });
      // Hot seat & campaign load: a new viewer or a new/loaded campaign must not inherit the previous cursor position or caption.
      const cursorCampaignKey = (state: GameState): string => state.playthroughId ?? state.gameId ?? '';
      let cursorScope = {
        viewer: deps.session.getState().currentPlayer,
        campaignKey: cursorCampaignKey(deps.session.getState()),
      };
      deps.session.subscribe(next => {
        const nextCampaignKey = cursorCampaignKey(next);
        if (next.currentPlayer === cursorScope.viewer && nextCampaignKey === cursorScope.campaignKey) return;
        cursorScope = { viewer: next.currentPlayer, campaignKey: nextCampaignKey };
        mapCursor.hide();
      });
      inputInitialized = true;
    }

    deps.audio.start(
      deps.session.getState(),
      deps.bus,
      () => deps.session.getState(),
      () => deps.roundPresentationGate.isSuppressed(),
    );
    deps.audio.setMasterVolume(deps.userSettingsStore.getMasterVolume());
    deps.audio.routeSoundEffects();
    deps.turnFlow.emitCurrentPlayerAudioSnapshot(deps.session.getState().currentPlayer);

    // Initial advisor check
    deps.advisorSystem.check(deps.session.getState());
    deps.turnFlow.showRequiredChoicesIfNeeded();

    // Start render loop
    deps.renderLoop.start();
    return spritesReady;
  }

  async function init(): Promise<void> {
    await deps.initializePlatform();

    window.addEventListener('resize', () => deps.renderLoop.resizeCanvas());

    createUI();
    // #notifications is created by the game shell inside createUI(), so notifier
    // can only be constructed here, not eagerly at module scope (#787 phase 4).
    const notifier = views.notificationCenter({
      layer: deps.getElementById('notifications') as HTMLElement,
      getState: () => deps.session.getState(),
      recordBookkeeping: deps.recordNotificationBookkeeping,
      isSuppressed: () => deps.roundPresentationGate.isSuppressed(),
      playCue: (cue) => {
        // A bespoke toast cue replaces the generic chime.
        if (cue) {
          void deps.audio.playNotificationStinger(cue).catch(() => {});
        } else {
          deps.audio.playCue('notification');
        }
      },
      onFocusTarget: deps.focusNotificationTarget,
    });
    deps.setNotifier(notifier);
    // Needs the real `notifier`, so deferred here alongside it rather than
    // installed eagerly at module scope (#787 phase 5).
    installGlobalShortcuts({
      target: window,
      selection: deps.selection,
      router: deps.router,
      notifier,
      isInteractionBlocked: () => deps.host.isInteractionBlocked(),
    });
    await deps.userSettingsStore.refresh();

    if (import.meta.env.MODE === 'e2e') {
      // Browser tests use the live camera transform without accessing game state or the camera.
      window.__CONQUESTORIA_E2E_GET_VISIBLE_HEX_COPIES__ = coord => deps.renderLoop.visibleHexCopies(coord);
    }

    // #846 / #2056: a developer scenario or an e2e autosave entry, when the page asks for one. The
    // harness is handed over only in a dev or e2e build (`main.ts`), so production never loads it.
    if (deps.devHarness) {
      const harness = await deps.devHarness();
      const entry = await harness.enterRequestedCampaign({
        session: deps.session,
        bus: deps.bus,
        uiLayer: deps.uiLayer,
        getElementById: deps.getElementById,
        loadAutosave: deps.saves.loadMostRecentAutoSaveEntry,
        enterCampaign: async (state, title) => { await deps.campaignEntry.enterCampaign(state, title); },
        enterSoloCampaign: state => deps.campaignEntry.enterCampaignForE2E(state),
        centerOn: coord => deps.renderLoop.camera.centerOn(coord),
        selectUnit: id => deps.selectionController.selectUnit(id),
        getVisibleHexCopies: coord => deps.renderLoop.visibleHexCopies(coord),
        getCityBadgeSlots: (cityId, slot) => deps.renderLoop.cityBadgeSlots(cityId, slot),
      }, window.location.search);
      if (entry) {
        projectScenarioProgress = entry.victoryProgress;
        return;
      }
    }

    await deps.campaignEntry.showStartSavePanel();
  }

  return {
    init,
    createUI,
    startGame,
    closeOutliner: () => { outlinerState.outliner?.close(); },
    getVictoryProgressSection: (state, viewerId) => projectScenarioProgress?.(state, viewerId),
  };
}
