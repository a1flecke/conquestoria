/**
 * Owns campaign entry: the start/save panel, new-game mode selection, and
 * `enterCampaign`'s hot-seat-handoff-aware game-start ritual (#787 phase 10).
 *
 * `startGame` (GameSessionController) and this controller are mutually
 * referential -- `showGameModeSelection`'s solo path calls `startGame()`
 * directly, and `GameSessionController.init()` calls this controller's
 * `showStartSavePanel()`. The composition root breaks the cycle with the
 * same deferred-but-eager `let` + wrapper-closure pattern `main.ts` already
 * used for `router`/`notifier` before this phase: `startGame` is passed in
 * as a thunk that resolves to the real controller once both exist.
 *
 * Pure `@/systems/*` and `@/core/*` helpers are imported directly. The
 * screens it opens come through the `campaignEntry` and `turnFlow` groups of
 * the `PanelViews` port (#2056 B4); platform services and `showNotification`
 * are threaded through as deps.
 */
import { beginCampaignEntry } from '@/application/campaign-entry-flow';
import type { CampaignEntryCandidate, CampaignEntryHandlers } from '@/application/campaign-entry-panel-views';
import type { EventBus } from '@/kernel/event-bus';
import { reportHandledFailure } from '@/application/diagnostics-journal';
import type { GameState, MapScript } from '@/core/types';
import { isGeographicMapScript, isGeoMapDataLoaded, loadGeoMapData } from '@/domain/world';
import type { GameAudio, GameSession, SaveRepository, UnpublishedStateWriter } from '@/application/ports';
import type { PanelHost } from '@/application/panel-host';
import type { PanelViews } from '@/application/panel-views-port';
import type { UserSettingsStore } from '@/application/user-settings-store';
import type { TurnFlowController } from '@/application/controllers/turn-flow-controller';
import { RoundPresentationGate } from '@/application/presentation/round-presentation-gate';
import { createNewGame, createHotSeatGame } from '@/engine/setup/game-state';
import { applyPersistedUserSettings, applyCouncilTalkLevelOverride } from '@/application/settings-merge';
import { acknowledgeTurnHandoffSummary } from '@/engine/turn/hotseat-events';
import { getCivilizationLiveness } from '@/domain/civs';

export interface CampaignEntryController {
  enterCampaign(state: GameState, message: string, persistBeforeReady?: boolean): Promise<void> | null;
  enterCampaignForE2E(state: GameState): Promise<void>;
  showStartSavePanel(): Promise<void>;
  showGameModeSelection(): void;
}

export interface CampaignEntryControllerDeps {
  readonly session: GameSession;
  readonly saves: SaveRepository;
  /** #1015: `pre-world-entry` / `viewer-not-yet-revealed` are the only reasons this controller may write silently. */
  readonly unpublished: UnpublishedStateWriter;
  readonly uiLayer: HTMLDivElement;
  /** #2056 B4: the menu and setup screens, campaign entry, and the hot-seat handoff a resumed hot-seat campaign shows. */
  readonly panelViews: Pick<PanelViews, 'turnFlow' | 'campaignEntry'>;
  readonly audio: Pick<GameAudio, 'setMasterVolume'>;
  readonly bus: EventBus;
  readonly roundPresentationGate: RoundPresentationGate;
  readonly host: Pick<PanelHost, 'setBlockingOverlay'>;
  readonly turnFlow: Pick<TurnFlowController, 'handleVictoryIfNeeded' | 'closePanelsForHandoff'> & Partial<Pick<TurnFlowController, 'enterCurtainForHandoff' | 'cancelActiveHandoff'>>;
  readonly userSettingsStore: Pick<UserSettingsStore, 'getPersisted' | 'refresh' | 'getMasterVolume' | 'setCustomCivilizations' | 'getOverrides'>;
  readonly getElementById: (id: string) => HTMLElement | null;
  readonly showNotification: (message: string, type?: 'info' | 'success' | 'warning') => void;
  /** Forward reference to `GameSessionController.startGame` -- see file docblock. */
  readonly startGame: () => Promise<void>;
  readonly reloadPage: () => void;
}

export function createCampaignEntryController(deps: CampaignEntryControllerDeps): CampaignEntryController {
  const views = deps.panelViews.campaignEntry;
  let entryFlowGeneration = 0;
  let activeEntryHandoffCleanup: (() => void) | null = null;

  function releaseActiveEntryHandoff(): void {
    const cleanup = activeEntryHandoffCleanup;
    activeEntryHandoffCleanup = null;
    cleanup?.();
  }

  /** Entry continues while the screen is already up, so a later failure is journalled rather than thrown. */
  function reportEntryFailure(entry: Promise<void> | null): void {
    entry?.catch(error => reportHandledFailure(error, 'campaign-entry:enter'));
  }

  function enterCampaign(
    state: GameState,
    message: string,
    persistBeforeReady: boolean = false,
  ): Promise<void> | null {
    releaseActiveEntryHandoff();
    deps.turnFlow.cancelActiveHandoff?.();
    const flowGeneration = ++entryFlowGeneration;
    deps.getElementById('save-panel')?.remove();
    deps.unpublished.adopt(applyPersistedUserSettings(state, deps.userSettingsStore.getPersisted()), 'pre-world-entry');
    if (deps.session.getState().gameOver) {
      const spritesReady = deps.startGame();
      deps.turnFlow.handleVictoryIfNeeded();
      return spritesReady;
    }
    const hotSeat = deps.session.getState().hotSeat;
    if (!hotSeat) {
      const spritesReady = deps.startGame();
      deps.showNotification(message, 'info');
      return spritesReady;
    }

    const player = hotSeat.players.find(candidate => candidate.slotId === deps.session.getState().currentPlayer);
    deps.host.setBlockingOverlay('turn-handoff');
    deps.roundPresentationGate.suppress();
    if (deps.turnFlow.enterCurtainForHandoff) {
      deps.turnFlow.enterCurtainForHandoff(deps.session.getState(), deps.session.getState().currentPlayer);
    } else {
      deps.audio.setMasterVolume(0);
      deps.turnFlow.closePanelsForHandoff();
    }
    let readyState: 'pending' | 'started' = 'pending';
    let handoffReleased = false;
    let controller: ReturnType<typeof deps.panelViews.turnFlow.handoff> | undefined;
    const releaseHandoffResources = (removeOverlayDom: boolean): void => {
      if (handoffReleased) return;
      handoffReleased = true;
      if (activeEntryHandoffCleanup === cleanupSuperseded) activeEntryHandoffCleanup = null;
      if (removeOverlayDom) controller?.remove();
      deps.roundPresentationGate.resume();
      deps.host.setBlockingOverlay(null);
      deps.audio.setMasterVolume(deps.userSettingsStore.getMasterVolume());
    };
    const cleanupSuperseded = (): void => releaseHandoffResources(true);
    activeEntryHandoffCleanup = cleanupSuperseded;
    try {
      controller = deps.panelViews.turnFlow.handoff(
        deps.uiLayer,
        deps.session.getState(),
        deps.session.getState().currentPlayer,
        player?.name ?? 'Player',
        {
          initiallyReady: !persistBeforeReady,
          preparingLabel: 'Saving campaign…',
          onReady: async summary => {
            if (readyState !== 'pending' || entryFlowGeneration !== flowGeneration) return false;
            const liveState = deps.session.getState();
            const viewerId = liveState.currentPlayer;
            const viewerCiv = liveState.civilizations[viewerId];
            if (liveState.gameOver || !viewerCiv?.isHuman || !getCivilizationLiveness(liveState, viewerId).living) {
              return false;
            }
            readyState = 'started';
            const acknowledgement = acknowledgeTurnHandoffSummary(
              liveState,
              viewerId,
              summary,
            );
            const acknowledgedState = {
              ...acknowledgement.state,
              commandSequence: (acknowledgement.state.commandSequence ?? 0) + 1,
            };
            deps.unpublished.adopt(acknowledgedState, 'viewer-not-yet-revealed');
            try {
              await deps.saves.autoSave(deps.session.getState());
            } catch (error) {
              reportHandledFailure(error, 'campaign-entry:acknowledge-autosave', 'save-failure');
              // Entry persistence already succeeded; acknowledgement may safely retry later.
            }
            if (entryFlowGeneration !== flowGeneration) return false;
            releaseHandoffResources(false);
            reportEntryFailure(deps.startGame());
            if (acknowledgement.playStrategicWarningAudio) {
              deps.bus.emit('ai:strategic-warning-audio', {
                viewerId,
                turn: summary.turn,
              });
            }
            deps.showNotification(message, 'info');
            return true;
          },
        },
      );
    } catch (error) {
      releaseHandoffResources(false);
      throw error;
    }

    if (!persistBeforeReady) return null;
    let persistInFlight: Promise<void> | null = null;
    const persist = (): Promise<void> => {
      if (entryFlowGeneration !== flowGeneration) return Promise.resolve();
      if (persistInFlight) return persistInFlight;
      const run = (async () => {
        try {
          await deps.saves.autoSave(deps.session.getState());
          if (entryFlowGeneration !== flowGeneration) return;
          controller.setReady(deps.session.getState());
        } catch (error) {
          reportHandledFailure(error, 'campaign-entry:initial-autosave', 'save-failure');
          if (entryFlowGeneration !== flowGeneration) return;
          controller.setError(
            'The campaign could not be saved. Retry before opening the first turn.',
            {
              onRetry: () => void persist(),
              onReturnToSaves: () => {
                releaseHandoffResources(true);
                deps.reloadPage();
              },
            },
          );
        }
      })().finally(() => {
        if (persistInFlight === run) persistInFlight = null;
      });
      persistInFlight = run;
      return run;
    };
    void persist();
    return null;
  }

  function enterCampaignForE2E(state: GameState): Promise<void> {
    if (state.hotSeat) throw new Error('E2E direct entry does not bypass hot-seat handoff.');
    const spritesReady = enterCampaign(state, `Welcome back! Turn ${state.turn}`);
    if (!spritesReady) throw new Error('E2E direct entry requires a solo campaign.');
    return spritesReady;
  }

  function beginEntry(
    candidate: CampaignEntryCandidate,
    invoker: HTMLButtonElement,
    handlers: CampaignEntryHandlers,
  ): Promise<'entered' | 'cancelled'> {
    return beginCampaignEntry(candidate, invoker, { ...handlers, showChallengePrompt: views.legacyChallengePrompt });
  }

  async function showStartSavePanel(): Promise<void> {
    releaseActiveEntryHandoff();
    deps.turnFlow.cancelActiveHandoff?.();
    const savePanelGeneration = ++entryFlowGeneration;
    let saveLoadInFlight = false;
    const runSingleFlightLoad = async (work: () => Promise<void>): Promise<void> => {
      if (saveLoadInFlight || entryFlowGeneration !== savePanelGeneration) return;
      saveLoadInFlight = true;
      try {
        await work();
      } finally {
        saveLoadInFlight = false;
      }
    };
    await views.savePanel(deps.uiLayer, deps.saves, {
      onNewGame: () => {
        if (entryFlowGeneration !== savePanelGeneration) return;
        showGameModeSelection();
      },
      onContinue: invoker => runSingleFlightLoad(async () => {
        const loaded = await deps.saves.loadMostRecentAutoSaveEntry();
        if (entryFlowGeneration !== savePanelGeneration) return;
        if (!loaded) throw new Error('Autosave no longer exists.');
        await beginEntry(
          { kind: 'stored', loaded },
          invoker,
          {
            persistStoredChoice: deps.saves.rewriteLoadedSaveEntry,
            persistImport: deps.saves.autoSave,
            onReady: state => {
              if (entryFlowGeneration !== savePanelGeneration) return;
              reportEntryFailure(enterCampaign(state, `Welcome back! Turn ${state.turn}`));
            },
          },
        );
      }),
      onLoadEntry: (source, invoker) => runSingleFlightLoad(async () => {
        const loaded = await deps.saves.loadSaveEntry(source);
        if (entryFlowGeneration !== savePanelGeneration) return;
        if (!loaded) throw new Error('Save no longer exists.');
        await beginEntry(
          { kind: 'stored', loaded },
          invoker,
          {
            persistStoredChoice: deps.saves.rewriteLoadedSaveEntry,
            persistImport: deps.saves.autoSave,
            onReady: state => {
              if (entryFlowGeneration !== savePanelGeneration) return;
              reportEntryFailure(enterCampaign(state, `Game loaded! Turn ${state.turn}`));
            },
          },
        );
      }),
      onImportSave: (state, invoker) => runSingleFlightLoad(async () => {
        await beginEntry(
          { kind: 'import', state },
          invoker,
          {
            persistStoredChoice: deps.saves.rewriteLoadedSaveEntry,
            persistImport: deps.saves.autoSave,
            onReady: readyState => {
              if (entryFlowGeneration !== savePanelGeneration) return;
              reportEntryFailure(enterCampaign(
                readyState,
                `Save imported! Turn ${readyState.turn}`,
              ));
            },
          },
        );
      }),
    });
  }

  /**
   * Geographic maps need their tile/river data loaded before the synchronous game constructors run (#1456).
   * A map that needs no load starts immediately and synchronously, exactly as before; otherwise the load is
   * returned so the setup screen can show its busy state, and the game is created only once it has resolved.
   * `loadGeoMapData` is single-flight per script and clears a failed flight, so pressing Start again retries.
   */
  /**
   * While the player is still choosing, start fetching the selected geographic map in the background so pressing
   * Start finds it ready. Best effort: a failure here is silent, and Start asks again (a failed fetch leaves no
   * memory, see geo-map-data.queries.ts), so the player only ever sees an error from a Start they actually pressed.
   */
  function prefetchGeoMapData(mapScript: MapScript): void {
    if (isGeographicMapScript(mapScript) && !isGeoMapDataLoaded(mapScript)) {
      loadGeoMapData(mapScript).catch(() => {});
    }
  }

  interface PendingGeoStart {
    readonly generation: number;
    readonly script: MapScript;
    readonly promise: Promise<void>;
  }
  let pendingGeoStart: PendingGeoStart | null = null;
  function startAfterGeoMapData(
    setupGeneration: number,
    mapScript: MapScript | undefined,
    start: () => void,
  ): void | Promise<void> {
    if (entryFlowGeneration !== setupGeneration) return;
    if (!isGeographicMapScript(mapScript) || isGeoMapDataLoaded(mapScript)) {
      start();
      return;
    }
    // Single flight per active setup screen + map script: a second request while
    // loading shares it and cannot create a second game; cancelling setup before
    // resolution prevents launching from a closed screen.
    if (
      pendingGeoStart
      && pendingGeoStart.generation === setupGeneration
      && pendingGeoStart.script === mapScript
    ) {
      return pendingGeoStart.promise;
    }
    const flight = loadGeoMapData(mapScript)
      .then(() => {
        if (entryFlowGeneration !== setupGeneration) return;
        start();
      })
      .finally(() => {
        if (pendingGeoStart?.promise === flight) pendingGeoStart = null;
      });
    pendingGeoStart = { generation: setupGeneration, script: mapScript, promise: flight };
    return flight;
  }

  function showGameModeSelection(): void {
    releaseActiveEntryHandoff();
    const modeGeneration = ++entryFlowGeneration;
    let modeTransition: 'idle' | 'loading' | 'completed' = 'idle';
    let modePanel: HTMLElement;

    const transitionMode = async (
      openSetup: (
        currentSettings: Awaited<ReturnType<typeof deps.userSettingsStore.refresh>>,
        setupGeneration: number,
      ) => void,
    ): Promise<void> => {
      if (modeTransition !== 'idle' || entryFlowGeneration !== modeGeneration) return;
      modeTransition = 'loading';
      let currentSettings: Awaited<ReturnType<typeof deps.userSettingsStore.refresh>>;
      try {
        currentSettings = await deps.userSettingsStore.refresh();
      } catch (error) {
        reportHandledFailure(error, 'campaign-entry:refresh-settings');
        if (entryFlowGeneration === modeGeneration) {
          modeTransition = 'idle';
          deps.showNotification('Could not load saved settings. Try again.', 'warning');
        }
        return;
      }
      if (entryFlowGeneration !== modeGeneration) return;
      modeTransition = 'completed';
      const setupGeneration = ++entryFlowGeneration;
      modePanel.remove();
      openSetup(currentSettings, setupGeneration);
    };

    modePanel = views.gameModeSelect(deps.uiLayer, {
      initialTitle: 'New Campaign',
      // Back returns to the main menu. It used to do nothing, leaving a blank map with no way forward but a reload.
      onCancel: () => {
        entryFlowGeneration += 1;
        void showStartSavePanel();
      },
      onChooseSolo: (title) => {
        void transitionMode((currentSettings, setupGeneration) => {
          const savedCustomCivilizations = currentSettings.customCivilizations ?? [];
          views.campaignSetup(deps.uiLayer, {
            settings: deps.saves,
            initialTitle: title,
            onStartSolo: (config) => {
              const start = (): void => {
                if (entryFlowGeneration !== setupGeneration) return;
                entryFlowGeneration += 1;
                const newGame = createNewGame({
                  civType: config.civType,
                  mapSize: config.mapSize,
                  opponentCount: config.opponentCount,
                  gameTitle: config.gameTitle,
                  // Merge: persisted A/V settings first, then per-game setup choices (e.g. beastsMode) win
                  settingsOverrides: { ...deps.userSettingsStore.getOverrides(), ...config.settingsOverrides },
                  customCivilizations: config.customCivilizations,
                  seed: config.seed,
                  mapScript: config.mapScript,
                  startPlacementMode: config.startPlacementMode,
                  opponentChallenge: config.opponentChallenge,
                });
                deps.unpublished.adopt(applyCouncilTalkLevelOverride(newGame, currentSettings.councilTalkLevel), 'pre-world-entry');
                reportEntryFailure(deps.startGame());
              };
              return startAfterGeoMapData(setupGeneration, config.mapScript, start);
            },
            onMapScriptChosen: prefetchGeoMapData,
            onCustomCivilizationsChanged: (customCivilizations) => {
              deps.userSettingsStore.setCustomCivilizations(customCivilizations);
            },
            onCancel: () => showGameModeSelection(),
          }, {
            initialCustomCivilizations: savedCustomCivilizations,
          });
        });
      },
      onChooseHotSeat: (title) => {
        void transitionMode((currentSettings, setupGeneration) => {
          const savedCustomCivilizations = currentSettings.customCivilizations ?? [];
          views.hotSeatSetup(deps.uiLayer, {
            settings: deps.saves,
            onComplete: (config, opponentChallenge) => {
              const start = (): void => {
                if (entryFlowGeneration !== setupGeneration) return;
                entryFlowGeneration += 1;
                const newGame = createHotSeatGame(config, undefined, title, opponentChallenge ?? 'standard');
                deps.unpublished.adopt(applyCouncilTalkLevelOverride(newGame, currentSettings.councilTalkLevel), 'pre-world-entry');
                reportEntryFailure(enterCampaign(
                  deps.session.getState(),
                  `Hot seat game started! ${config.players.filter(p => p.isHuman).length} players`,
                  true,
                ));
              };
              return startAfterGeoMapData(setupGeneration, config.mapScript, start);
            },
            onMapScriptChosen: prefetchGeoMapData,
            onCustomCivilizationsChanged: (customCivilizations) => {
              deps.userSettingsStore.setCustomCivilizations(customCivilizations);
            },
            onCancel: () => {
              showGameModeSelection();
            },
          }, {
            initialCustomCivilizations: savedCustomCivilizations,
          });
        });
      },
    });
  }

  return { enterCampaign, enterCampaignForE2E, showStartSavePanel, showGameModeSelection };
}
