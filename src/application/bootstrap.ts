/**
 * The composition root (#787 phase 10b-g, extended in phases 13 and 11).
 * `createAppComposition` constructs every controller `main.ts` used to build
 * at module scope -- `host`, `ceremonies`, `diplomacyActions`,
 * `panelActions`, `selectionController`, `turnFlow`, `playerActions`,
 * `mapInteraction`, `hud`, `campaignEntry`, `gameSession`,
 * `presentationContext`, `panelRegistry`, and `router` -- plus, as of phase
 * 11, `showNotification` and `maybeShowPendingHoardChoice` themselves (both
 * were the last two `main.ts`-local functions; neither needed to live
 * outside this file, they just predated the composition split). Returns the
 * handful of controllers `main.ts` still needs a direct reference to
 * (`gameSession` and `presentationContext` for the final `bootstrap()` call
 * below; the rest are exposed for testability, not because `main.ts` itself
 * still reaches for them). `bootstrap()` itself is unchanged: it still
 * sequences presentation registration, minor-civ notification listeners, and
 * `gameSession.init()`, against the `presentationContext`/`gameSession` this
 * file constructs.
 *
 * `main.ts` keeps only the true externally-supplied primitives (`canvas`,
 * `uiLayer`, `renderLoop`, `audio`, `bus`, `session`, `selection`,
 * `userSettingsStore`, `roundPresentationGate`, `advisorSystem`) and the
 * `notifier` binding itself -- as of phase 11 a `{ current }` box, not a
 * bare `let` (the `architecture-boundaries.test.ts` boundary test bans
 * module-scope `let` outright; the deferred-assignment semantics
 * `GameSessionController.init()`'s `setNotifier` callback relies on are
 * unchanged, only the container shape is). `getNotifier`/`setNotifier`
 * still cross the file boundary exactly as before -- `main.ts` owns the box,
 * this file only ever reads/writes it through the accessor pair.
 */
import type { EventBus } from '@/kernel/event-bus';
import { AdvisorSystem } from '@/application/advisor-system';
import type { GameState } from '@/core/types';
import { createMapRenderViewCache, projectMapRenderView } from '@/application/view-models/map-render-view';
import type { RenderAssetDemand } from '@/application/view-models/map-render-view.types';
import type { RoundPresentationGate } from '@/application/presentation/round-presentation-gate';
import type { GameAudio, GameSession, MapInputDevices, MapRenderer, Notifier, SaveRepository, SelectionStore, SpriteArt, UnpublishedStateWriter } from '@/application/ports';
import type { PanelViews, PlaytestExportButtonView } from '@/application/panel-views-port';
import type { UserSettingsStore } from '@/application/user-settings-store';
import type { NotificationEntry } from '@/core/notification-log';
import { createCeremonyCoordinator, type CeremonyCoordinator } from '@/application/controllers/ceremony-coordinator';
import { createSelectionController, type SelectionController } from '@/application/controllers/selection-controller';
import { createDiplomacyActionsController, type DiplomacyActionsController } from '@/application/controllers/diplomacy-actions-controller';
import { createPanelActionsController, type PanelActionsController } from '@/application/controllers/panel-actions-controller';
import { createPlayerActionController, type PlayerActionController } from '@/application/controllers/player-action-controller';
import { createMapInteractionController, type MapInteractionController } from '@/application/controllers/map-interaction-controller';
import { createTurnFlowController, type TurnFlowController } from '@/application/controllers/turn-flow-controller';
import { createHomelandPanelController } from '@/application/controllers/homeland-panel-controller';
import { createHudController, type HudController } from '@/application/controllers/hud-controller';
import { createCampaignEntryController, type CampaignEntryController } from '@/application/controllers/campaign-entry-controller';
import { createGameSessionController, type GameSessionController, type GameSessionDevHarness } from '@/application/controllers/game-session-controller';
import { registerAllPresentation, type PresentationContext } from '@/application/presentation/register-all';
import { createPanelHost, type PanelHost } from '@/application/panel-host';
import { createPanelRouter, type PanelRouter } from '@/application/panel-router';
import { installPanelFocusManager } from '@/application/panel-focus-manager';
import { installBundledGeoMapDataFetcher } from '@/application/geo-map-asset-fetcher';
import { installInvariantThrowDefault, setInvariantViolationSink } from '@/kernel/invariant';
import { installPublishedStateFreezeDefault } from '@/kernel/published-state-freeze';
import { installDevelopmentOracleDefault } from '@/engine/state-invariants/development-oracle';
import {
  createDiagnosticsJournal,
  setActiveDiagnosticsJournal,
  type DiagnosticsJournal,
} from '@/application/diagnostics-journal';
import { createIntentJournal, type IntentJournal } from '@/application/intent-journal';
import type { PanelContext, PanelRegistry } from '@/application/panel-registry';
import {
  getCurrentCiv,
  getCurrentCivDef,
  clearUnloadState,
  prefersReducedMotion,
  scanBeastSightings,
  scanSubmarineSightings,
  focusNotificationTarget,
  focusPirateTarget,
  applyPirateActionResult,
  notifyPlayer,
} from '@/application/cross-cutting-helpers';
import { getHoardChoicePreview } from '@/systems/beast-system';
import { resolveGeneralDefinition, type GeneralDefinition } from '@/systems/great-general-definitions';
import { getPendingGeneralChoiceForViewer } from '@/systems/great-general-system';
import { dispatchPlayerEmpireActionCommand } from '@/application/controllers/command-empire-action-dispatch';
import {
  createPlaytestRecorder,
  isPlaytestRecorderEnabled,
  withPlaytestEndTurn,
  type PlaytestRecorder,
} from '@/application/playtest-recorder';

export interface AppServices {
  readonly bus: EventBus;
  readonly presentationContext: PresentationContext;
  /**
   * #2056 B4: registers the UI adapter's own bus listeners (the minor-civ notifications), after presentation and
   * before the session initializes. `src/main.ts` supplies it, so the application layer never imports `src/adapters/ui`.
   */
  readonly registerUiListeners: () => void;
  readonly gameSession: Pick<GameSessionController, 'init'>;
}

export async function bootstrap(services: AppServices): Promise<void> {
  // #1994 / #1995 / #1996: dev and e2e (Vite dev server) builds throw on invariants, freeze
  // published state, and run the development oracle; production builds skip them.
  installInvariantThrowDefault(import.meta.env.DEV);
  installPublishedStateFreezeDefault(import.meta.env.DEV);
  installDevelopmentOracleDefault(import.meta.env.DEV);
  // #1456: how a geographic map's bulk data is fetched (a browser-side asset URL; the core loader has none).
  installBundledGeoMapDataFetcher();
  registerAllPresentation(services.bus, services.presentationContext);
  services.registerUiListeners();
  await services.gameSession.init();
}

export interface AppCompositionDeps {
  readonly canvas: HTMLCanvasElement;
  readonly uiLayer: HTMLDivElement;
  readonly renderLoop: MapRenderer;
  readonly audio: GameAudio;
  readonly bus: EventBus;
  readonly roundPresentationGate: RoundPresentationGate;
  readonly session: GameSession;
  /** #1015: the restricted silent writer, handed only to the controllers that own a named reason. */
  readonly unpublished: UnpublishedStateWriter;
  readonly selection: SelectionStore;
  readonly userSettingsStore: UserSettingsStore;
  readonly saves: SaveRepository;
  /** #2056 B4: the renderer's sprite art, for the DOM panels that draw it. */
  readonly art: SpriteArt;
  /** #2056 B4 / #2472: starts loading viewer-authorized map art (`warmCampaignAssets`). */
  readonly warmMapAssets: (demand: RenderAssetDemand) => Promise<void>;
  readonly inputDevices: MapInputDevices;
  /** #2056 B4: the platform's one-time startup (offline service worker, desktop menu); the first step of `init()`. */
  readonly initializePlatform: () => Promise<void>;
  /** #2056 B4: the DOM panels the controllers open (the UI adapter's `panelViews`). */
  readonly panelViews: PanelViews;
  readonly getNotifier: () => Notifier;
  readonly setNotifier: (notifier: Notifier) => void;
  /**
   * #1244: the page's `location.search`. The playtest recorder is constructed only when this says
   * `?playtest=1`; absent (the default, and every test that does not opt in) means it is not built.
   */
  readonly playtestSearch?: string;
  /** #2056 B4: draws the recorder's export button (the UI adapter's); called only when the recorder is built. */
  readonly playtestExportButton: PlaytestExportButtonView;
  /** #2056 B4: the scenario and e2e campaign entries, supplied by `main.ts` only in a dev or e2e build. */
  readonly devHarness?: () => Promise<GameSessionDevHarness>;
}

export interface AppComposition {
  /** #1244: null unless `?playtest=1`. Nothing else in the app reads it. */
  readonly playtestRecorder: PlaytestRecorder | null;
  /** #1997: local-only diagnostics journal recording failures and production invariant violations. */
  readonly diagnosticsJournal: DiagnosticsJournal;
  readonly intentJournal: IntentJournal;
  readonly selectionController: SelectionController;
  readonly playerActions: PlayerActionController;
  readonly turnFlow: TurnFlowController;
  readonly hud: HudController;
  readonly gameSession: GameSessionController;
  readonly presentationContext: PresentationContext;
}

export function createAppComposition(deps: AppCompositionDeps): AppComposition {
  const {
    canvas, uiLayer, renderLoop, audio, bus, roundPresentationGate,
    session, unpublished, selection, userSettingsStore, saves, art, warmMapAssets, inputDevices, panelViews, getNotifier, setNotifier,
  } = deps;
  // #1996: what the notifier and the advisor Council record about what they have already shown (the
  // notification log, the hot-seat handoff queue, the Council callback ledger). Either can run during a
  // publication, a hot-seat handoff or a deferred end-turn round, where publishing would be wrong.
  const recordPresentationBookkeeping = (next: GameState): void => unpublished.adopt(next, 'presentation-bookkeeping');
  const advisorSystem = new AdvisorSystem(bus, recordPresentationBookkeeping);

  // #1997: local-only diagnostics journal persisted in IndexedDB.
  const distribution = import.meta.env.VITE_CONQUESTORIA_DISTRIBUTION ?? 'web';
  const buildId = `${distribution}-${import.meta.env.MODE}`;
  const diagnosticsJournal = createDiagnosticsJournal({
    buildId,
    storage: {
      read: saves.readDiagnosticsJournal,
      write: saves.writeDiagnosticsJournal,
      clear: saves.clearDiagnosticsJournal,
    },
    getContext: () => {
      const state = session.getStateIfPresent();
      return state ? { seed: state.gameId, turn: state.turn } : undefined;
    },
  });
  setActiveDiagnosticsJournal(diagnosticsJournal);
  setInvariantViolationSink(record => {
    diagnosticsJournal.record('invariant-violation', 'invariant', new Error(record.message));
  });
  if (typeof window !== 'undefined') {
    diagnosticsJournal.installGlobalListeners(window);
  }
  void diagnosticsJournal.hydrate();

  // #1998: rolling per-round intent journal for deterministic bug-report replay.
  const intentJournal = createIntentJournal();
  let trackedRound: { readonly gameId: string | null; readonly turn: number } | null = null;
  session.subscribe(state => {
    const currentGameId = state.gameId ?? null;
    if (trackedRound === null || currentGameId !== trackedRound.gameId) {
      trackedRound = { gameId: currentGameId, turn: state.turn };
      intentJournal.reset(state);
      return;
    }
    if (state.turn > trackedRound.turn) {
      trackedRound = { gameId: currentGameId, turn: state.turn };
      intentJournal.captureRoundBase(state);
    }
  });

  // #1244: an observer, built only behind the flag. `panelRegistry` is declared further down, so its DOM
  // ids are read lazily, on the first UI mutation (after composition has finished).
  const playtestRecorder: PlaytestRecorder | null = deps.playtestSearch !== undefined
    && isPlaytestRecorderEnabled(deps.playtestSearch)
    ? createPlaytestRecorder({
      session,
      uiLayer,
      panelDomIds: () => Object.fromEntries(
        Object.entries(panelRegistry).map(([panelId, descriptor]) => [descriptor.domId, panelId]),
      ),
    })
    : null;

  // Thin wrapper (not extracted, see cross-cutting-helpers.ts's module docblock
  // for why): delegates to the pure `notifyPlayer`, but stays a sibling
  // function here so its many controller consumers' `showNotification` dep
  // keeps working as a bare reference (#787 phase 11 -- moved from `main.ts`,
  // which owned it only because it needed the `notifier` closure; resolved
  // via `getNotifier()` here like every other notifier-dependent callback in
  // this file).
  function showNotification(
    message: string,
    type: NotificationEntry['type'] = 'info',
    target?: NotificationEntry['target'],
  ): void {
    notifyPlayer(getNotifier(), session, message, type, target);
  }

  /**
   * `executeAttack`'s post-kill beast-hoard hook (#787 phase 11 -- moved
   * from `main.ts`, which owned it only because it predated the composition
   * split, not because it needed to live outside this file). References
   * `hud`, a `const` declared later in this function -- safe because this
   * function is never invoked until real gameplay, well after
   * `createAppComposition` returns, the same deferred-but-eager pattern
   * every other forward reference in this file already uses.
   */
  function maybeShowPendingHoardChoice(): void {
    const pending = (session.getState().beasts?.pendingHoardChoices ?? [])
      .find(p => p.civId === session.getState().currentPlayer);
    if (!pending) return;
    const preview = getHoardChoicePreview(session.getState(), pending.lairId);
    panelViews.rewardChoices.beastHoard(uiLayer, preview, choice => {
      // #1015 / #2467: routed through canonical command dispatch (publishes & emits beast:hoard-claimed).
      dispatchPlayerEmpireActionCommand({ session, bus }, {
        action: { kind: 'apply-hoard-choice', lairId: pending.lairId, choice },
      });
      maybeShowPendingHoardChoice();
    });
  }

  /**
   * #544 MR3: mirrors maybeShowPendingHoardChoice's shape exactly -- see that
   * function's docblock for why this lives here rather than in a dedicated
   * controller. spawnGeneralForCiv's own state update also needs a hud.update()
   * (the new General's XP/history bookkeeping doesn't affect any HUD-visible
   * field today, but session.commit already triggers a full refresh via the
   * normal render path, so no explicit hud.update() call is needed here the
   * way the hoard-choice panel needs one for its gold/tech-name side effects).
   */
  function maybeShowPendingGeneralChoice(): void {
    const pending = getPendingGeneralChoiceForViewer(session.getState(), session.getState().currentPlayer);
    if (!pending) return;
    const candidates = pending.candidateDefinitionIds
      .map(id => resolveGeneralDefinition(session.getState(), id))
      .filter((g): g is GeneralDefinition => g !== undefined);
    if (candidates.length === 0) return;
    panelViews.rewardChoices.generalCandidates(uiLayer, candidates, generalDefinitionId => {
      const result = dispatchPlayerEmpireActionCommand({ session, bus }, {
        action: { kind: 'spawn-general', generalDefinitionId },
      });
      if (!result.ok) return;
      // #889: the choice had no acknowledgement; one concise line, owner-addressed like every other consequence.
      const chosen = candidates.find(candidate => candidate.id === generalDefinitionId);
      if (chosen) getNotifier().deliver(pending.civId, `${chosen.name} answers the call and takes command.`, 'success');
      maybeShowPendingGeneralChoice();
    });
  }

  /**
   * Owns the panel DOM layer and the interaction-blocking overlay flag,
   * replacing `createUiInteractionState()` (#787 phase 5).
   */
  const host: PanelHost = createPanelHost(uiLayer);

  /**
   * `router` and `panelContext` are circular by construction (a panel's
   * `open(ctx)` reads `ctx.router` to potentially chain-open another panel),
   * so `panelContext` is built first with `notifier`/`router` behind getters
   * that resolve to the live bindings once they exist -- the same
   * deferred-but-eager pattern `notifier` itself already uses in `main.ts`.
   */
  let router: PanelRouter;
  const panelContext: PanelContext = {
    session,
    get notifier() { return getNotifier(); },
    host,
    selection,
    get router() { return router; },
  };

  function setBlockingOverlay(id: string | null): void {
    host.setBlockingOverlay(id);
  }

  /**
   * Owns the wonder-discovery and legendary-completion ceremony queues plus
   * the move-settle defer flag, replacing three module-scope bindings
   * (#787 phase 6). Subscribes to `host.onInteractionUnblocked` for the pump
   * that used to live inside `setBlockingOverlay` above.
   */
  const ceremonies: CeremonyCoordinator = createCeremonyCoordinator({
    host,
    views: panelViews.ceremonies,
    reducedMotion: prefersReducedMotion,
    requestMapHighlight: (item, reducedMotion) => {
      renderLoop.requestWonderDiscoveryHighlight(item.coord, item.visual, { reducedMotion });
    },
    playDiscoveryAudio: wonderId => {
      void audio.playNaturalWonderDiscovery(wonderId);
    },
    openAtlas: wonderId => panelActions.openWonderAtlas(wonderId),
    openCity: cityId => {
      const city = session.getState().cities[cityId];
      if (city) panelActions.openCityPanelForCity(city);
    },
    openJournal: cityId => {
      if (session.getState().cities[cityId]) panelActions.openWonderPanelForCityId(cityId);
    },
    openHallOfFame: () => panelActions.openHallOfFame(),
  });

  /**
   * Owns the diplomacy, minor-civ, and crisis-interaction handlers (#787 phase
   * 10b-a). `hud` and `selectionController` are wrapped in thin lazily-evaluating
   * objects, not passed directly -- both are `const`s not assigned until later
   * in this function (`selectionController` right below this, `hud` further
   * down), so a direct reference here would capture `undefined` at construction
   * time. Same deferred-but-eager closure pattern `selectionController` itself
   * already uses for `updateHUD: () => hud.update()` below. `openDiplomacyPanel`
   * is `PanelActionsController`'s own function (phase 10b-c), but `panelActions`
   * is constructed just below `diplomacyActions`, so the same lazy-wrapper
   * treatment applies here too, not a direct reference.
   */
  const diplomacyActions: DiplomacyActionsController = createDiplomacyActionsController({
    session,
    saves,
    bus,
    uiLayer,
    panelViews,
    showNotification,
    openDiplomacyPanel: () => panelActions.openDiplomacyPanel(),
    selectionController: { selectUnit: (unitId, opts) => selectionController.selectUnit(unitId, opts) },
  });

  /**
   * Owns every panel opener extracted across #787 phases 10b-b (utility/world-event
   * panels), 10b-c (unit/network/civ-management panels), and 10b-d (the two
   * largest panels: `openCityPanelForCity`, `openEspionagePanel`). `hud` and
   * `selectionController` use the same deferred-but-eager lazy-wrapper pattern
   * as `diplomacyActions` above, for the same reason (neither is assigned yet
   * at this point). `diplomacyActions` needs no such wrapper here since it is
   * constructed just above. `router` DOES need the wrapper -- it is a `let`
   * not assigned until `createPanelRouter(...)` further down (after
   * `panelRegistry`, which itself needs this controller's methods) -- same
   * pattern `turnFlow`'s own `router` dep below already uses. `executeUpgrade`
   * is a lazy wrapper around `playerActions.executeUpgrade` (#787 phase 13),
   * since `playerActions` isn't constructed until later in this function --
   * same deferred-but-eager reason as `router` just above.
   * `focusNotificationTarget`/`focusPirateTarget`/`applyPirateActionResult`/
   * `currentCiv`/`currentCivDef` are inline arrows calling the pure functions
   * in `src/application/cross-cutting-helpers.ts` (#787 phase 10b-f) --
   * `getNotifier()` inside those arrows resolves through `main.ts`'s
   * `notifier` box, not assigned until `init()`, same deferred-but-eager
   * pattern as `router` just below.
   */
  const panelActions: PanelActionsController = createPanelActionsController({
    session,
    saves,
    bus,
    uiLayer,
    panelViews,
    art,
    getElementById: id => document.getElementById(id),
    selection,
    audio,
    renderLoop,
    showNotification,
    // Lazy wrapper: `playerActions` is constructed after `panelActions`, same deferred-but-eager
    // pattern as `executeUpgrade` below. The callback only runs after the panel is open.
    showEspionageCaptureChoice: (spyId, spyOwner) => playerActions.showEspionageCaptureChoice(spyId, spyOwner),
    focusNotificationTarget: target => focusNotificationTarget(renderLoop, getNotifier(), session, target),
    focusPirateTarget: target => focusPirateTarget(renderLoop, getNotifier(), target),
    applyPirateActionResult: (result, successMessage) => applyPirateActionResult(
      { session, bus, showNotification },
      result,
      successMessage,
    ),
    currentCiv: () => getCurrentCiv(session),
    currentCivDef: () => getCurrentCivDef(session),
    diplomacyActions,
    // Lazy wrapper: `playerActions` (10b-e, extended in phase 13) is
    // constructed after `panelActions`, same deferred-but-eager pattern
    // `router`/`hud`/`selectionController` below already use.
    executeUpgrade: (unitId, targetType) => playerActions.executeUpgrade(unitId, targetType),
    router: { open: panel => router.open(panel) },
    hud: { closeDrawer: () => hud.closeDrawer(), update: () => hud.update() },
    selectionController: {
      selectUnit: (unitId, opts) => selectionController.selectUnit(unitId, opts),
      deselectUnit: () => selectionController.deselectUnit(),
      startAutoExplore: (unitId) => selectionController.startAutoExplore(unitId),
    },
  });

  /**
   * Owns unit selection: `selectUnit`, `deselectUnit`, `selectNextUnit`, and the
   * animated-move / auto-explore / journey lifecycle around a selected unit
   * (#787 phase 8c). `foundCityAction`/`performWorkerAction`/`getUnitTurnFlow`/
   * `restAction`/`ensurePlayerWarState`/`executeUpgrade` are all lazy wrappers
   * around `playerActions` (phase 10b-e, extended in phase 13), constructed
   * after this controller further down.
   */
  const selectionController: SelectionController = createSelectionController({
    session,
    audio,
    saves,
    selection,
    renderLoop,
    bus,
    uiLayer,
    panelViews,
    host,
    ceremonies,
    getInfoPanel: () => document.getElementById('info-panel'),
    focusMap: () => canvas.focus({ preventScroll: true }),
    showNotification,
    updateHUD: () => hud.update(),
    clearUnloadState: () => clearUnloadState(selection),
    getUnitTurnFlow: () => playerActions.getUnitTurnFlow(),
    foundCityAction: () => playerActions.foundCityAction(),
    performWorkerAction: action => playerActions.performWorkerAction(action),
    performPreach: (unitId, cityId) => playerActions.performPreach(unitId, cityId),
    restAction: () => playerActions.restAction(),
    openNetworkIntentPanel: panelActions.openNetworkIntentPanel,
    openUnitStackPicker: panelActions.openUnitStackPicker,
    openPirateHeadquartersAssault: panelActions.openPirateHeadquartersAssault,
    openHallOfFame: panelActions.openHallOfFame,
    handleEstablishRoute: diplomacyActions.handleEstablishRoute,
    executeUpgrade: (unitId, targetType) => playerActions.executeUpgrade(unitId, targetType),
    ensurePlayerWarState: targetCivId => playerActions.ensurePlayerWarState(targetCivId),
    scanBeastSightings: () => scanBeastSightings(session, unpublished, bus),
    scanSubmarineSightings: () => scanSubmarineSightings(session, bus),
    currentCiv: () => getCurrentCiv(session),
    advisorSystem,
  });

  /** The turn-1 homeland choice panel (#1837); `turnFlow` offers it and the panel registry can open it. */
  const homelandPanel = createHomelandPanelController({ session, uiLayer, panelViews, getElementById: id => document.getElementById(id), renderLoop, showNotification });

  /**
   * Owns turn advancement: `endTurn`, the hot-seat handoff lifecycle, AI-move
   * replay, difficulty application at handoff, and "entering a viewer's turn"
   * (#787 phase 9). `router`/`notifier` are wrapped in thin lazily-evaluating
   * objects, not passed directly -- `router` is a `let` not assigned until
   * `createPanelRouter(...)` below, and `getNotifier()` resolves through
   * `main.ts`'s `notifier` box, not assigned until `init()` runs. Same
   * deferred-but-eager pattern as `presentationContext`'s
   * `get notifier()`/`get router()` getters further down.
   */
  const turnFlow: TurnFlowController = withPlaytestEndTurn(createTurnFlowController({
    session,
    saves,
    unpublished,
    selection,
    renderLoop,
    bus,
    uiLayer,
    panelViews,
    audio,
    router: {
      close: panel => router.close(panel),
      open: panel => router.open(panel),
      closeGroup: group => router.closeGroup(group),
    },
    roundPresentationGate,
    ceremonies,
    notifier: {
      withHappenedTurn: (turn, fn) => getNotifier().withHappenedTurn(turn, fn),
      clearForHandoff: () => getNotifier().clearForHandoff?.(),
    },
    clearHudForHandoff: curtain => hud.clearForHandoff(curtain),
    closeOutlinerForHandoff: () => gameSession.closeOutliner(),
    userSettingsStore,
    getElementById: id => document.getElementById(id),
    getNetworkIntentPanel: () => document.querySelector('[aria-label="Network intent"]'),
    closeVictoryProgressPanel: panelActions.closeVictoryProgressPanel,
    refreshVictoryProgressPanel: panelActions.refreshVictoryProgressPanel,
    showNotification,
    updateHUD: () => hud.update(),
    setBlockingOverlay,
    currentCiv: () => getCurrentCiv(session),
    // Lazy wrapper: `playerActions` (10b-e) is constructed after `turnFlow`
    // (it needs `turnFlow.endTurn` as a direct dep), same deferred-but-eager
    // reverse forward-reference as `selectionController`'s dep above.
    getUnitTurnFlow: () => playerActions.getUnitTurnFlow(),
    deselectUnit: selectionController.deselectUnit,
    selectNextUnit: selectionController.selectNextUnit,
    scheduleSelectNextUnit: selectionController.scheduleSelectNextUnit,
    scanBeastSightings: () => scanBeastSightings(session, unpublished, bus),
    scanSubmarineSightings: () => scanSubmarineSightings(session, bus),
    maybeShowPendingHoardChoice,
    maybeShowPendingGeneralChoice,
    maybeShowHomelandChoice: () => { homelandPanel.offerHomelandChoiceOnce(); },
    checkAdvisors: () => advisorSystem.check(session.getState()),
    // `campaignEntry` is declared after `turnFlow` (it needs `turnFlow` itself
    // as a dep) -- same deferred-but-eager forward reference `router`/`notifier`
    // already use elsewhere in this function; safe because this closure is not
    // invoked until real gameplay.
    showGameModeSelection: () => campaignEntry.showGameModeSelection(),
    reloadPage: () => window.location.reload(),
    openCityPanelForCity: panelActions.openCityPanelForCity,
  }), playtestRecorder);

  /**
   * Owns the player-unit-action functions `getUnitTurnFlow`, `performWorkerAction`,
   * `performPreach`, `ensurePlayerWarState`, `restAction`,
   * `showEspionageCaptureChoice` (#787 phase 10b-e), and `executeAttack`,
   * `foundCityAction`, `executeUpgrade`, `beginPlayerCityAssault`,
   * `executeMinorCivConquest` (#787 phase 13 -- see this controller's own
   * module docblock for the plan-staleness deviations). Constructed after
   * both `selectionController` and `turnFlow` so it can take direct
   * references to both -- see the lazy wrappers those two use above for the
   * reverse direction of this same three-way forward reference.
   * `advisorSystem` is passed directly (a real, already-constructed object,
   * not a lazy binding). `maybeShowPendingHoardChoice` is now a sibling
   * function in this same file (#787 phase 11), passed bare like every
   * other hoisted-function dep. `getNotifier()` still resolves through
   * `main.ts`'s `notifier` box, not assigned until `init()` runs.
   */
  const playerActions: PlayerActionController = createPlayerActionController({
    session,
    bus,
    audio,
    uiLayer,
    panelViews,
    selection,
    selectionController,
    turnFlow,
    hud: { update: () => hud.update() },
    renderLoop,
    showNotification,
    setBlockingOverlay,
    currentCiv: () => getCurrentCiv(session),
    notifier: { choice: (message, actions) => getNotifier().choice(message, actions) },
    advisorSystem,
    maybeShowPendingHoardChoice,
  });

  /**
   * Owns the two map-input entry points, `handleHexTap` and
   * `handleHexLongPress` (#787 phase 8d). `executeAttack`/
   * `executeMinorCivConquest`/`beginPlayerCityAssault` are now
   * `playerActions` methods (#787 phase 13) rather than `main.ts`-local
   * hoisted functions; `mapInteraction` is constructed after `playerActions`
   * so direct references work with no wrapper needed -- same as
   * `openCityPanelForCity` (a `panelActions` method, 10b-d) already does.
   */
  const mapInteraction: MapInteractionController = createMapInteractionController({
    session,
    selection,
    selectionController,
    renderLoop,
    audio,
    bus,
    uiLayer,
    panelViews,
    getElementById: id => document.getElementById(id),
    showNotification,
    updateHUD: () => hud.update(),
    clearUnloadState: () => clearUnloadState(selection),
    currentCiv: () => getCurrentCiv(session),
    openPirateWaters: panelActions.openPirateWaters,
    openUnitStackPicker: panelActions.openUnitStackPicker,
    openCityPanelForCity: panelActions.openCityPanelForCity,
    openWonderAtlas: panelActions.openWonderAtlas,
    executeAttack: playerActions.executeAttack,
    executeMinorCivConquest: playerActions.executeMinorCivConquest,
    beginPlayerCityAssault: playerActions.beginPlayerCityAssault,
    bombardCity: playerActions.bombardCity,
    holdSiege: playerActions.holdSiege,
    beginPlayerCampAssault: playerActions.beginPlayerCampAssault,
    finalizePendingCityCaptureChoice: turnFlow.finalizePendingCityCaptureChoice,
  });

  /**
   * Owns the HUD readout, the treasury drawer, the anti-aircraft-overlay
   * toggle button, and the map viewport bottom inset (#787 phase 10).
   */
  const hud: HudController = createHudController({
    session,
    bus,
    renderLoop,
    canvas,
    router: { open: panel => router.open(panel) },
    getElementById: id => document.getElementById(id),
    getDrawerMountRoot: () => document.getElementById('game-shell') ?? document.body,
    panelViews,
  });

  const mapRenderViewCache = createMapRenderViewCache();
  const projectCurrentRenderView = (state: GameState) => projectMapRenderView(state, mapRenderViewCache, {
    includeSupplyOverlay: renderLoop.isSupplyOverlayEnabled(state.currentPlayer),
  });
  renderLoop.setSupplyOverlayChangeHandler?.((viewerId, enabled) => {
    const live = session.getStateIfPresent();
    if (live && live.currentPlayer === viewerId) {
      renderLoop.setRenderView(projectMapRenderView(live, mapRenderViewCache, {
        includeSupplyOverlay: enabled,
      }));
    }
  });

  // The two refreshes `session.commit()` performs on every state publication.
  // Registered once, here, rather than repeated as a three-statement discipline
  // at each write site. Renderer first, matching the order the manual pairs used.
  // Moved here from module scope alongside `hud`'s own construction (#787
  // phase 10b-g) -- `hud` didn't exist yet at `main.ts`'s old subscribe site.
  session.subscribe(next => renderLoop.setRenderView(projectCurrentRenderView(next)));
  session.subscribe(() => hud.update());

  /**
   * Owns campaign entry: the start/save panel, mode selection, and
   * `enterCampaign` (#787 phase 10). `startGame` is a forward reference to
   * `gameSession` (declared `let` just below and assigned immediately after)
   * -- the same deferred-but-eager pattern `router`/`notifier` already use,
   * needed because `gameSession` itself depends on `campaignEntry`.
   */
  let gameSession: GameSessionController;
  const campaignEntry: CampaignEntryController = createCampaignEntryController({
    session,
    saves,
    unpublished,
    uiLayer,
    panelViews,
    audio,
    bus,
    roundPresentationGate,
    host,
    turnFlow,
    userSettingsStore,
    getElementById: id => document.getElementById(id),
    showNotification,
    startGame: () => gameSession.startGame(),
    reloadPage: () => window.location.reload(),
  });

  /**
   * Owns app startup: `init`, `createUI`, `startGame`, and the
   * `inputInitialized` construct-once guard (#787 phase 10).
   */
  gameSession = createGameSessionController({
    session,
    saves,
    selection,
    renderLoop,
    warmMapAssets,
    projectRenderAssetDemand: state => projectCurrentRenderView(state).assetDemand,
    inputDevices,
    panelViews,
    initializePlatform: deps.initializePlatform,
    audio,
    bus,
    canvas,
    uiLayer,
    documentRef: document,
    host,
    router: {
      toggle: panel => router.toggle(panel),
      open: panel => router.open(panel),
      close: panel => router.close(panel),
      closeGroup: group => router.closeGroup(group),
      isOpen: panel => router.isOpen(panel),
    },
    roundPresentationGate,
    advisorSystem,
    userSettingsStore,
    turnFlow,
    mapInteraction,
    selectionController,
    hud,
    campaignEntry,
    ceremonies,
    getElementById: id => document.getElementById(id),
    showNotification,
    foundCityAction: playerActions.foundCityAction,
    maybeShowPendingHoardChoice,
    maybeShowPendingGeneralChoice,
    recordNotificationBookkeeping: recordPresentationBookkeeping,
    setNotifier,
    focusNotificationTarget: target => focusNotificationTarget(renderLoop, getNotifier(), session, target),
    openCityPanelForCity: panelActions.openCityPanelForCity,
    exportDiagnostics: async () => {
      await diagnosticsJournal.flush();
      const invariantJournal = await saves.readInvariantJournal().catch(() => []);
      const save = session.getStateIfPresent() ?? null;
      const replayWindow = intentJournal.exportReplayWindow();
      const text = diagnosticsJournal.exportBundleText({ save, invariantJournal, replayWindow });
      const turnSuffix = save ? `-turn${save.turn}` : '';
      return saves.exportTextFile(`conquestoria-diagnostics${turnSuffix}.json`, text);
    },
    devHarness: deps.devHarness,
  });

  /**
   * Shared deps for the domain presentation registrars replacing 72
   * module-scope `bus.on(...)` registrations (#787 phase 7). `notifier`/`router`
   * resolve through getters -- the same deferred-but-eager pattern
   * `panelContext` above already uses -- since both are only assigned once
   * `init()` runs.
   */
  const presentationContext: PresentationContext = {
    session,
    get notifier() { return getNotifier(); },
    get router() { return router; },
    ceremonies,
    selection,
    requestDeliveryVisual: unitId => renderLoop.applyDeliveryVisual(unitId),
    applyCombatVisual: (result, presentation) => renderLoop.applyCombatVisual(result, presentation),
    playGeneralAbility: moment => renderLoop.playGeneralAbility(moment),
    showEspionageCaptureChoice: (spyId, spyOwner) => playerActions.showEspionageCaptureChoice(spyId, spyOwner),
    uiLayer,
    panelViews,
    art,
    playCue: cue => audio.playCue(cue),
    maybeShowPendingHoardChoice: () => maybeShowPendingHoardChoice(),
    isPresentationSuppressed: () => roundPresentationGate.isSuppressed(),
    resetAdvisorMessage: id => advisorSystem.resetMessage(id),
    checkAdvisors: () => advisorSystem.check(session.getState()),
    showNotification: (message, type, target) => showNotification(message, type, target),
  };

  /**
   * Replaces `togglePanel`'s 288-line `else if` chain (#787 phase 5). Panels
   * that require a specific target -- a city id, a hex coord -- have no
   * parameterless "open the current one" call, so their `open` throws; they
   * still need a registry entry so `closeGroup`/`isOpen`/`close` (all
   * DOM-derived off `domId`) behave correctly when a 'main' or 'transient'
   * sweep runs. `openCityPanelForCity`'s and `openWonderPanelForCityId`'s real
   * entry points both now live in `PanelActionsController` (10b-c, 10b-d).
   * The territory-inspection panel has no such entry point of
   * its own -- it opens only as a side effect of `mapInteraction.handleHexLongPress`
   * (#787 phase 8d), which is not itself in this registry.
   */
  const panelRegistry = {
    council: { domId: 'council-panel', group: 'main', open: () => panelActions.openCouncilPanel() },
    tech: { domId: 'tech-panel', group: 'main', open: () => panelActions.openTechPanel() },
    city: {
      domId: 'city-panel',
      group: 'main',
      open: () => {
        throw new Error("'city' is parameterized -- call panelActions.openCityPanelForCity(city) directly, not router.open('city').");
      },
    },
    espionage: { domId: 'espionage-panel', group: 'main', open: () => panelActions.openEspionagePanel() },
    diplomacy: { domId: 'diplomacy-panel', group: 'main', open: () => panelActions.openDiplomacyPanel() },
    marketplace: { domId: 'marketplace-panel', group: 'main', open: () => panelActions.openMarketplacePanel() },
    network: { domId: 'network-panel', group: 'transient', open: () => panelActions.openNetworkPanel() },
    wonder: {
      domId: 'wonder-panel',
      group: 'transient',
      open: () => {
        throw new Error("'wonder' is parameterized -- call panelActions.openWonderPanelForCityId(cityId) directly, not router.open('wonder').");
      },
    },
    'wonder-atlas': { domId: 'wonder-codex-panel', group: 'transient', open: () => panelActions.openWonderAtlas() },
    bestiary: { domId: 'bestiary-panel', group: 'transient', open: () => panelActions.openBestiary() },
    'hall-of-fame': { domId: 'hall-of-fame-panel', group: 'transient', open: () => panelActions.openHallOfFame() },
    'pirate-waters': { domId: 'pirate-waters-panel', group: 'transient', open: () => panelActions.openPirateWaters() },
    'grand-contest': { domId: 'grand-contest-panel', group: 'main', open: () => panelActions.openGrandContestPanel() },
    'notification-log': { domId: 'notification-log', group: 'transient', open: () => panelActions.openNotificationLog() },
    'city-overview': { domId: 'city-overview-panel', group: 'main', open: () => panelActions.openCityOverviewPanel() },
    'territory-inspection': {
      domId: 'territory-inspection-panel',
      group: 'transient',
      open: () => {
        throw new Error(
          "'territory-inspection' opens only via mapInteraction.handleHexLongPress(coord) (#787 phase 8d) -- not router.open('territory-inspection').",
        );
      },
    },
    'pacing-debug': { domId: 'pacing-debug-panel', group: 'transient', open: () => panelActions.openPacingDebugPanel() },
    'strategic-arsenal': { domId: 'strategic-arsenal-panel', group: 'transient', open: () => panelActions.openStrategicArsenalPanel() },
    governance: { domId: 'governance-panel', group: 'transient', open: () => panelActions.openGovernancePanel() },
    // Turn-1 homeland choice (#1837). Registered so a hot-seat handoff closes it with every other transient panel.
    homeland: { domId: 'homeland-panel', group: 'transient', open: () => { homelandPanel.openHomelandChoiceIfActive(); } },
    'victory-progress': {
      domId: 'victory-progress-panel',
      group: 'main',
      open: () => panelActions.openVictoryProgressPanel(gameSession.getVictoryProgressSection),
    },
    // Imperatively-opened action panels: parameterized entries whose open()
    // throws (the parameterized-panel pattern), registered purely so
    // closeGroup/isOpen cover them — most importantly the hot-seat handoff's
    // closePanelsForHandoff, which closes BOTH groups at every seat boundary:
    // none of these may carry a seat's war declaration, settlement terms,
    // worker or unit decisions, assault confirm, empire grid or route draft to
    // the next viewer.
    'foreign-city-entry': {
      domId: 'foreign-city-entry-panel',
      group: 'transient',
      open: () => {
        throw new Error("'foreign-city-entry' opens only via the map engagement flow -- not router.open('foreign-city-entry').");
      },
    },
    'war-goal': {
      domId: 'war-goal-panel',
      group: 'transient',
      open: () => {
        throw new Error("'war-goal' opens only via the diplomacy panel's war actions -- not router.open('war-goal').");
      },
    },
    'war-conference': {
      domId: 'war-conference-panel',
      group: 'transient',
      open: () => {
        throw new Error("'war-conference' opens only via the diplomacy panel's war actions -- not router.open('war-conference').");
      },
    },
    'settlement-offer': {
      domId: 'settlement-offer-panel',
      group: 'transient',
      open: () => {
        throw new Error("'settlement-offer' opens only via the diplomacy panel's settlement action -- not router.open('settlement-offer').");
      },
    },
    'establish-route': {
      domId: 'establish-route-panel',
      group: 'transient',
      open: () => {
        throw new Error("'establish-route' opens only via the diplomacy actions controller -- not router.open('establish-route').");
      },
    },
    'unit-delete': {
      domId: 'unit-delete-confirmation-panel',
      group: 'transient',
      open: () => {
        throw new Error("'unit-delete' opens only via the unit selection command -- not router.open('unit-delete').");
      },
    },
    'worker-task-warning': {
      domId: 'worker-task-warning-panel',
      group: 'transient',
      open: () => {
        throw new Error("'worker-task-warning' opens only via the map engagement flow -- not router.open('worker-task-warning').");
      },
    },
    'worker-replacement-confirm': {
      domId: 'worker-replacement-confirm-panel',
      group: 'transient',
      open: () => {
        throw new Error("'worker-replacement-confirm' opens only via the unit selection command -- not router.open('worker-replacement-confirm').");
      },
    },
    'pirate-assault': {
      domId: 'pirate-headquarters-assault-panel',
      group: 'transient',
      open: () => {
        throw new Error("'pirate-assault' opens only via the pirate headquarters assault flow -- not router.open('pirate-assault').");
      },
    },
    'city-grid': {
      domId: 'city-grid',
      group: 'transient',
      open: () => {
        throw new Error("'city-grid' opens only via its imperative caller -- not router.open('city-grid').");
      },
    },
  } satisfies PanelRegistry;

  router = createPanelRouter({ host, registry: panelRegistry, context: panelContext });
  // #1459: one focus-entry / focus-restore / Escape contract for every registry panel.
  installPanelFocusManager({
    layer: uiLayer, registry: panelRegistry, isInteractionBlocked: () => host.isInteractionBlocked(),
    focusMap: () => canvas.focus({ preventScroll: true }),
  });

  if (playtestRecorder) {
    // The only visible trace of the recorder; the file goes through the platform's local save path.
    deps.playtestExportButton(uiLayer, {
      onExport: () => saves.exportTextFile('conquestoria-playtest-log.json', playtestRecorder.exportText()),
    });
  }

  return { selectionController, playerActions, turnFlow, hud, gameSession, presentationContext, playtestRecorder, diagnosticsJournal, intentJournal };
}
