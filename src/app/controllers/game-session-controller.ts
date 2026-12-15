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
 * Everything this file calls that is a pure `@/systems/*`, `@/core/*`,
 * `@/renderer/*`, `@/input/*`, `@/storage/*`, or `@/ui/*` helper is imported
 * directly, matching the precedent set by every prior controller in this
 * arc. Only concrete platform services, sibling controllers, and the
 * main.ts-local functions this phase does NOT move are threaded through as
 * deps.
 */
import type { RenderLoop } from '@/renderer/render-loop';
import type { AudioSystem } from '@/audio/audio-system';
import type { EventBus } from '@/core/event-bus';
import type { AdvisorSystem } from '@/ui/advisor-system';
import type { VictoryProgressSection } from '@/ui/victory-progress-panel';
import type { GameSession, Notifier, SaveRepository, SelectionStore } from '@/app/ports';
import type { PanelHost } from '@/app/panel-host';
import type { PanelRouter } from '@/app/panel-router';
import type { UserSettingsStore } from '@/app/user-settings-store';
import type { TurnFlowController } from '@/app/controllers/turn-flow-controller';
import type { MapInteractionController } from '@/app/controllers/map-interaction-controller';
import type { SelectionController } from '@/app/controllers/selection-controller';
import type { HudController } from '@/app/controllers/hud-controller';
import type { CampaignEntryController } from '@/app/controllers/campaign-entry-controller';
import type { CeremonyCoordinator } from '@/app/controllers/ceremony-coordinator';
import type { City, GameState } from '@/core/types';
import { RoundPresentationGate } from '@/presentation/round-presentation-gate';
import { createGameShell, type GameShellOutliner } from '@/ui/game-shell';
import { createNotificationCenter } from '@/ui/notification-center';
import { createIconLegendOverlay } from '@/ui/icon-legend';
import { showPauseMenu } from '@/ui/pause-menu-panel';
import { TouchHandler, type InputCallbacks } from '@/input/touch-handler';
import { MouseHandler } from '@/input/mouse-handler';
import { installKeyboardShortcuts } from '@/input/keyboard-shortcuts';
import { installKeyboardMapCursor } from '@/input/keyboard-map-cursor';
import { isGeographicMapScript, loadGeoMapData } from '@/systems/geo-map-data';
import { createKeyboardCursorStatus } from '@/ui/keyboard-cursor-status';
import { hexToPixel } from '@/systems/hex-utils';
import { fortifyUnitInState, unfortifyUnitInState } from '@/systems/unit-lifecycle-system';
import { collectSpriteDemand, initSprites } from '@/renderer/sprites/sprite-loader';
import { preloadOutpostMarker } from '@/renderer/improvements/resource-outpost-marker';
import { preloadFortMarker } from '@/renderer/improvements/fort-marker';
import { preloadCrisisBadgeMarkers } from '@/renderer/improvements/crisis-badge-markers';
import { preloadReligionBadgeMarker } from '@/renderer/improvements/religion-badge-marker';
import { preloadLoyaltyPressureBadgeMarker } from '@/renderer/improvements/loyalty-pressure-badge-marker';
import { preloadRailSegment } from '@/renderer/improvements/rail-segment-loader';
import { preloadTerrainTiles } from '@/renderer/terrain/terrain-tile-loader';
import { preloadNaturalWonderTiles } from '@/renderer/terrain/wonder-tile-loader';
import { preloadLegendaryWonderArt } from '@/renderer/wonders/legendary-wonder-art-loader';
import { getVisibleCityBadgeSlots, getVisibleHexViewportCopies } from '@/renderer/city-renderer';
import { SFX, routeSfxThrough } from '@/audio/sfx';
import { installGlobalShortcuts } from '@/app/global-shortcuts';
import { registerConquestoriaServiceWorker } from '@/platform/service-worker';
import { initializeDesktopMenu } from '@/platform/desktop-menu';
import { resolveOpponentChallenge, setPendingOpponentChallenge, resolveChallengeForCiv, setPendingChallengeForCiv } from '@/core/opponent-challenge';
import { resolveSuperweaponsFlag } from '@/systems/superweapons-flag';

/** The narrow slice of `RenderLoop` this controller needs. */
export type GameSessionRenderer = Pick<RenderLoop, 'setGameState' | 'setTouchHandler' | 'start' | 'resizeCanvas' | 'toggleSupplyOverlay' | 'isSupplyOverlayEnabled' | 'setKeyboardCursor'> & {
  readonly camera: RenderLoop['camera'];
};

/** The narrow slice of `AudioSystem` this controller needs. */
export type GameSessionAudio = Pick<
  AudioSystem,
  'start' | 'setMasterVolume' | 'getSfxRoutingNode' | 'setMusicVolume' | 'setSfxVolume'
  | 'setStingerVolume' | 'setMusicEnabled' | 'setSfxEnabled' | 'setStingerEnabled' | 'playNotificationStinger'
>;

export interface GameSessionController {
  init(): Promise<void>;
  createUI(): void;
  startGame(): Promise<void>;
  getVictoryProgressSection(state: GameState, viewerId: string): VictoryProgressSection | undefined;
}

export interface GameSessionControllerDeps {
  readonly session: GameSession;
  readonly saves: SaveRepository;
  readonly selection: SelectionStore;
  readonly renderLoop: GameSessionRenderer;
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
    'centerOnCurrentPlayer' | 'maybeShowCouncilInterrupt' | 'endTurn'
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
}

export function createGameSessionController(deps: GameSessionControllerDeps): GameSessionController {
  let inputInitialized = false;
  let projectScenarioProgress: GameSessionController['getVictoryProgressSection'] | undefined;
  let desktopOutliner: GameShellOutliner | undefined;
  let outlinerSubscriptionInstalled = false;

  function toggleDesktopOutliner(): boolean {
    if (!desktopOutliner) return false;
    return desktopOutliner.toggle(deps.session.getState());
  }

  function createUI(): void {
    createGameShell(deps.uiLayer, {
      onOpenCouncil: () => deps.router.open('council'),
      onOpenTech: () => deps.router.open('tech'),
      onOpenCity: () => deps.router.open('city-overview'),
      onOpenEspionage: () => deps.router.open('espionage'),
      onOpenDiplomacy: () => deps.router.open('diplomacy'),
      onOpenMarketplace: () => deps.router.open('marketplace'),
      onEndTurn: () => deps.turnFlow.endTurn(),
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
        const overlay = createIconLegendOverlay(viewerTechs);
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
        if (cityId in state.cities && state.cities[cityId].owner === state.currentPlayer) {
          deps.openCityPanelForCity?.(state.cities[cityId]);
        }
      },
      onSelectOutlinerUnit: (unitId, position) => {
        deps.selectionController.selectUnit(unitId);
        deps.renderLoop.camera.centerOn(position);
      },
      onOutlinerReady: outliner => {
        desktopOutliner = outliner;
      },
      onMapInsetsChange: (bottom, right) => deps.hud.setMapViewportInsets(bottom, right),
      onOpenMenu: () => {
        showPauseMenu(deps.uiLayer, {
          saveStorage: deps.saves,
          turn: deps.session.getState().turn,
          civName: deps.session.getState().civilizations[deps.session.getState().currentPlayer].name,
          onResume: () => {},
          onSave: async (slotId, name) => {
            await deps.saves.saveGame(slotId, name, deps.session.getState());
            deps.showNotification('Game saved.', 'info');
          },
          onNewGame: () => deps.campaignEntry.showGameModeSelection(),
          autoSave: () => deps.saves.autoSave(deps.session.getState()),
          saveHealth: {
            readJournal: () => deps.saves.readInvariantJournal(),
            clearJournal: () => deps.saves.clearInvariantJournal(),
          },
          onOpenBestiary: () => deps.router.open('bestiary'),
          opponentChallenge: resolveOpponentChallenge(deps.session.getState()),
          pendingOpponentChallenge: deps.session.getState().pendingOpponentChallenge,
          onOpponentChallengeChange: (challenge) => {
            deps.session.commit(setPendingOpponentChallenge(deps.session.getState(), challenge));
          },
          personalChallenge: resolveChallengeForCiv(deps.session.getState(), deps.session.getState().currentPlayer),
          pendingPersonalChallenge: deps.session.getState().civilizations[deps.session.getState().currentPlayer]?.pendingChallenge,
          onPersonalChallengeChange: (challenge) => {
            deps.session.commit(setPendingChallengeForCiv(deps.session.getState(), deps.session.getState().currentPlayer, challenge));
          },
          // Spec 3: per-channel audio settings
          audioSettings: {
            masterVolume:   deps.userSettingsStore.getMasterVolume(),   // tracked in memory across menu reopens
            musicVolume:    deps.session.getState().settings.musicVolume,
            sfxVolume:      deps.session.getState().settings.sfxVolume,
            stingerVolume:  deps.session.getState().settings.stingerVolume  ?? 1.0,
            musicEnabled:   deps.session.getState().settings.musicEnabled,
            soundEnabled:   deps.session.getState().settings.soundEnabled,
            stingerEnabled: deps.session.getState().settings.stingerEnabled ?? true,
          },
          onAudioSettingChange: (key, value) => {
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
          supplyWarningPreference: deps.session.getState().settings.supplyWarningPreference ?? 'all',
          onChangeSupplyWarningPreference: (preference) => {
            const state = deps.session.getState();
            deps.session.commit({
              ...state,
              settings: { ...state.settings, supplyWarningPreference: preference },
            });
          },
          // #545 MR7: mid-game superweapons toggle
          superweaponsPreference: resolveSuperweaponsFlag(deps.session.getState().settings),
          onChangeSuperweaponsPreference: (preference) => {
            const state = deps.session.getState();
            // Publishes: the HUD's strategic-arsenal button is gated on this flag (#1015).
            deps.session.commit({
              ...state,
              settings: { ...state.settings, superweapons: preference },
            });
          },
        });
      },
    });

    if (!outlinerSubscriptionInstalled) {
      let outlinerViewer: string | undefined;
      deps.session.subscribe(next => {
        if (outlinerViewer !== undefined && next.currentPlayer !== outlinerViewer) {
          outlinerViewer = next.currentPlayer;
          desktopOutliner?.close();
          return;
        }
        outlinerViewer = next.currentPlayer;
        if (desktopOutliner?.isOpen()) {
          desktopOutliner.render(next);
        }
      });
      outlinerSubscriptionInstalled = true;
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

    // Warm sprite cache non-blocking — renderers fall back to emoji while loading
    const civColors: Record<string, string> = {};
    for (const [civId, civ] of Object.entries(deps.session.getState().civilizations)) {
      civColors[civId] = civ.color;
    }
    const spritesReady = initSprites(civColors, collectSpriteDemand(deps.session.getState()));
    void spritesReady.catch(() => {});
    preloadOutpostMarker().catch(() => {});
    preloadFortMarker().catch(() => {});
    preloadCrisisBadgeMarkers().catch(() => {});
    preloadReligionBadgeMarker().catch(() => {});
    preloadLoyaltyPressureBadgeMarker().catch(() => {});
    preloadRailSegment().catch(() => {});
    preloadTerrainTiles().catch(() => {});
    preloadNaturalWonderTiles().catch(() => {});
    preloadLegendaryWonderArt().catch(() => {});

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
    deps.turnFlow.maybeShowCouncilInterrupt();
    deps.maybeShowPendingHoardChoice();
    deps.maybeShowPendingGeneralChoice();

    // Auto-save immediately so closing before turn 1 doesn't lose the game
    deps.saves.autoSave(deps.session.getState()).catch(() => {});

    // Input (only set up once)
    if (!inputInitialized) {
      // #1692: the game otherwise saves only at creation and at end of turn, so a reload or a mobile
      // browser evicting the hidden tab lost everything done this turn. Writes are serialized in
      // save-manager and keyed by turn, so this replaces the turn's own autosave and cannot land
      // after a later one.
      //
      // #1881: a hidden-tab save is the durable one (the tab is still alive, so the write can
      // commit). `pagehide` only gets a best-effort attempt for state no earlier save was asked to
      // persist, because browsers abort in-flight IndexedDB transactions during teardown; it can
      // never be the safety net. A failed hidden save is reported when the player returns.
      let lastRequestedState: ReturnType<typeof deps.session.getState> | undefined;
      let backgroundSaveFailed = false;
      const saveInBackground = (reason: 'hidden' | 'pagehide'): void => {
        const state = deps.session.getState();
        if (state === lastRequestedState) return;
        lastRequestedState = state;
        deps.saves.autoSave(state).catch((error: unknown) => {
          if (lastRequestedState === state) lastRequestedState = undefined;
          console.warn(`[save] background autosave (${reason}) failed:`, error instanceof Error ? error.message : error);
          if (reason === 'hidden') backgroundSaveFailed = true;
        });
      };
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          saveInBackground('hidden');
        } else if (backgroundSaveFailed) {
          backgroundSaveFailed = false;
          deps.showNotification('Progress could not be saved while the game was in the background. Save your game from the menu.', 'warning');
        }
      });
      window.addEventListener('pagehide', () => saveInBackground('pagehide'));
      deps.canvas.addEventListener('pointerdown', () => { if (deps.hud.isDrawerOpen()) deps.hud.closeDrawer(); });

      const callbacks: InputCallbacks = {
        onHexTap: deps.mapInteraction.handleHexTap,
        onHexLongPress: deps.mapInteraction.handleHexLongPress,
      };
      const touchHandler = new TouchHandler(deps.canvas, deps.renderLoop.camera, callbacks);
      deps.renderLoop.setTouchHandler(touchHandler);
      new MouseHandler(deps.canvas, deps.renderLoop.camera, callbacks, {
        canInteract: () => !deps.host.isInteractionBlocked(),
      });
      installKeyboardShortcuts(deps.documentRef, {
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
          if (unit.isFortified) {
            deps.session.commit(unfortifyUnitInState(deps.session.getState(), deps.session.getState().currentPlayer, selectedUnitId));
            deps.showNotification('Unit unfortified.', 'info');
          } else {
            deps.session.commit(fortifyUnitInState(deps.session.getState(), deps.session.getState().currentPlayer, selectedUnitId));
            deps.showNotification('Unit fortified. +25% defense until unfortified or moved.', 'info');
          }
          deps.selectionController.selectUnit(selectedUnitId);
        },
        onSettle: () => {
          const selectedUnitId = deps.selection.getSelectedUnitId();
          if (!selectedUnitId) return;
          const unit = deps.session.getState().units[selectedUnitId];
          if (!unit || unit.type !== 'settler') return;
          deps.foundCityAction();
        },
        onNextUnit: () => deps.selectionController.selectNextUnit(),
        onToggleOutliner: () => { toggleDesktopOutliner(); },
        onStartJourney: () => {
          const selectedUnitId = deps.selection.getSelectedUnitId();
          if (!selectedUnitId) return;
          deps.selection.setPendingIntent({ kind: 'journey', unitId: selectedUnitId });
          deps.showNotification('Tap a destination for this unit. Press Escape to cancel.', 'info');
        },
      }, {
        canHandle: () => !deps.host.isInteractionBlocked(),
      });
      // #1459: keyboard access to the map. Enter reuses the pointer's tap path.
      const cursorStatus = createKeyboardCursorStatus(deps.uiLayer);
      const mapCursor = installKeyboardMapCursor({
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
      // Hot seat: the next player must not inherit the previous player's cursor position or caption.
      let cursorViewer = deps.session.getState().currentPlayer;
      deps.session.subscribe(next => {
        if (next.currentPlayer === cursorViewer) return;
        cursorViewer = next.currentPlayer;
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
    routeSfxThrough(deps.audio.getSfxRoutingNode());
    deps.turnFlow.emitCurrentPlayerAudioSnapshot(deps.session.getState().currentPlayer);

    // Initial advisor check
    deps.advisorSystem.check(deps.session.getState());
    deps.turnFlow.showRequiredChoicesIfNeeded();

    // Start render loop
    deps.renderLoop.start();
    return spritesReady;
  }

  async function init(): Promise<void> {
    await registerConquestoriaServiceWorker();
    await initializeDesktopMenu();

    window.addEventListener('resize', () => deps.renderLoop.resizeCanvas());

    createUI();
    // #notifications is created by createGameShell() inside createUI(), so notifier
    // can only be constructed here, not eagerly at module scope (#787 phase 4).
    const notifier = createNotificationCenter({
      layer: deps.getElementById('notifications') as HTMLElement,
      getState: () => deps.session.getState(),
      recordBookkeeping: deps.recordNotificationBookkeeping,
      isSuppressed: () => deps.roundPresentationGate.isSuppressed(),
      playCue: (cue) => {
        // A bespoke toast cue replaces the generic chime.
        if (cue) {
          void deps.audio.playNotificationStinger(cue).catch(() => {});
        } else {
          SFX.notification();
        }
      },
      onFocusTarget: deps.focusNotificationTarget,
    });
    deps.setNotifier(notifier);
    // Needs the real `notifier`, so deferred here alongside it rather than
    // installed eagerly at module scope (#787 phase 5).
    installGlobalShortcuts({ target: window, selection: deps.selection, router: deps.router, notifier });
    await deps.userSettingsStore.refresh();

    if (import.meta.env.MODE === 'e2e') {
      // Browser tests use the live camera transform without accessing game state or the camera.
      window.__CONQUESTORIA_E2E_GET_VISIBLE_HEX_COPIES__ = coord => getVisibleHexViewportCopies(
        deps.session.getState(),
        deps.renderLoop.camera,
        deps.session.getState().currentPlayer,
        coord,
      );
    }

    // #846: developer scenario loader. import.meta.env.DEV is a Vite
    // compile-time constant (true for `vite`/`vite dev`, false for
    // `vite build`) -- this whole branch, and the dynamic imports inside it,
    // are dead code eliminated from the production bundle. Distinct from the
    // MODE === 'e2e' branch below: this is reachable under plain `yarn dev`,
    // not only the Playwright test build.
    if (import.meta.env.DEV) {
      const scenarioName = new URLSearchParams(window.location.search).get('scenario');
      if (scenarioName) {
        const { SCENARIOS } = await import('@/testing/scenarios');
        const definition = SCENARIOS[scenarioName];
        if (!definition) {
          throw new Error(`Unknown scenario "${scenarioName}". Known scenarios: ${Object.keys(SCENARIOS).join(', ')}`);
        }
        const { buildScenario } = await import('@/testing/scenario-builder');
        // #1456: a scenario on a geographic map needs that map's data loaded before the sync builder runs.
        const scenarioScript = definition.base.config.mapScript;
        if (isGeographicMapScript(scenarioScript)) await loadGeoMapData(scenarioScript);
        const baseline = buildScenario(definition);
        const freightStep = definition.steps.find(step => step.kind === 'freight-replay' || step.kind === 'freight-coast');
        if (freightStep) {
          const { getCoastStudySite, getFreightVictoryProgress, mountFreightReplayPanel, resumeFreightReplay } = await import('@/testing/freight-replay-panel');
          const site = freightStep.kind === 'freight-coast'
            ? getCoastStudySite(freightStep.coast)
            : undefined;
          const replay = await resumeFreightReplay(scenarioName, baseline);
          const playthroughId = replay.playthroughId;
          projectScenarioProgress = (state, viewerId) => playthroughId && state.playthroughId === playthroughId
            ? getFreightVictoryProgress(state, viewerId, site)
            : undefined;
          await deps.campaignEntry.enterCampaign(replay, baseline.gameTitle ?? definition.name);
          const toolbar = deps.getElementById('utility-toolbar');
          if (toolbar) {
            mountFreightReplayPanel(deps.uiLayer, toolbar, deps.session, deps.bus, {
              center: coord => deps.renderLoop.camera.centerOn(coord),
              selectTrader: id => deps.selectionController.selectUnit(id),
            }, site);
          }
          return;
        }
        await deps.campaignEntry.enterCampaign(baseline, `Scenario: ${definition.name}`);
        return;
      }
    }

    if (import.meta.env.MODE === 'e2e') {
      const { isExactAutosaveE2ERequest } = await import('@/testing/e2e-mode');
      if (isExactAutosaveE2ERequest(import.meta.env.MODE, window.location.search)) {
        const { installE2ERuntime } = await import('@/testing/e2e-runtime');
        await installE2ERuntime({
          loadAutosave: deps.saves.loadMostRecentAutoSaveEntry,
          enterSoloCampaign: (state: GameState) => deps.campaignEntry.enterCampaignForE2E(state),
          getVisibleHexCopies: coord => getVisibleHexViewportCopies(
            deps.session.getState(),
            deps.renderLoop.camera,
            deps.session.getState().currentPlayer,
            coord,
          ),
          getCityBadgeSlots: (cityId, slot) => getVisibleCityBadgeSlots(
            deps.session.getState(),
            deps.renderLoop.camera,
            deps.session.getState().currentPlayer,
            cityId,
            slot,
          ),
        });
        return;
      }
    }

    await deps.campaignEntry.showStartSavePanel();
  }

  return {
    init,
    createUI,
    startGame,
    getVictoryProgressSection: (state, viewerId) => projectScenarioProgress?.(state, viewerId),
  };
}
