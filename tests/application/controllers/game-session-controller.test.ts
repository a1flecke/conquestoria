import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { createGameSession } from '@/application/game-session';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { createSelectionStore } from '@/application/selection-store';
import { createPanelHost } from '@/application/panel-host';
import { RoundPresentationGate } from '@/application/presentation/round-presentation-gate';
import * as saveManager from '@/adapters/storage/save-manager';
import * as loyaltyPressureBadgeMarker from '@/adapters/renderer/improvements/loyalty-pressure-badge-marker';
import { warmCampaignAssets } from '@/adapters/renderer/campaign-asset-warmup';
import type { HudController } from '@/application/controllers/hud-controller';
import {
  createGameSessionController,
  type GameSessionControllerDeps,
  type GameSessionRenderer,
  type GameSessionAudio,
  type GameSessionDevHarness,
} from '@/application/controllers/game-session-controller';
import type { VictoryProgressSection } from '@/adapters/ui/victory-progress-panel';
import { createModuleBackedSaveRepository } from '../../helpers/module-backed-save-repository';
import { mapInputDevices } from '@/adapters/input/map-input-devices';
import { panelViews } from '@/adapters/ui/panel-views';
import { owned } from '../../helpers/owned-state';

vi.mock('@/adapters/storage/save-manager', async () => {
  const actual = await vi.importActual<typeof saveManager>('@/adapters/storage/save-manager');
  return {
    ...actual,
    autoSave: vi.fn().mockResolvedValue(undefined),
    readInvariantJournal: vi.fn().mockResolvedValue([]),
    clearInvariantJournal: vi.fn().mockResolvedValue(undefined),
  };
});

function makeFixture(): GameState {
  const state = createNewGame(undefined, 'game-session-controller', 'small');
  state.currentPlayer = 'player';
  return state;
}

function fakeRenderer(overrides: Partial<GameSessionRenderer> = {}): GameSessionRenderer {
  return {
    setRenderView: vi.fn(),
    setTouchHandler: vi.fn(),
    start: vi.fn(),
    resizeCanvas: vi.fn(),
    toggleSupplyOverlay: vi.fn(() => false),
    isSupplyOverlayEnabled: vi.fn(() => false),
    setKeyboardCursor: vi.fn(),
    visibleHexCopies: vi.fn(() => []),
    cityBadgeSlots: vi.fn(() => []),
    camera: {
      centerOn: vi.fn(), setMinZoomForMap: vi.fn(), hexSize: 32, width: 800, height: 600, isHexVisible: vi.fn(() => true),
      screenToHex: vi.fn(() => ({ q: 0, r: 0 })),
    } as unknown as GameSessionRenderer['camera'],
    ...overrides,
  };
}

function fakeAudio(overrides: Partial<GameSessionAudio> = {}): GameSessionAudio {
  return {
    start: vi.fn(),
    setMasterVolume: vi.fn(),
    routeSoundEffects: vi.fn(),
    playCue: vi.fn(),
    setMusicVolume: vi.fn(),
    setSfxVolume: vi.fn(),
    setStingerVolume: vi.fn(),
    setMusicEnabled: vi.fn(),
    setSfxEnabled: vi.fn(),
    setStingerEnabled: vi.fn(),
    playNotificationStinger: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function fakeHud(): HudController {
  return {
    update: vi.fn(),
    clearForHandoff: vi.fn(),
    setMapViewportInsets: vi.fn(),
    placeAirDefenseButton: vi.fn(),
    ensureDrawerMounted: vi.fn(),
    closeDrawer: vi.fn(),
    isDrawerOpen: vi.fn(() => false),
  };
}

function baseDeps(state: GameState, overrides: Partial<GameSessionControllerDeps> = {}): GameSessionControllerDeps {
  document.body.innerHTML = '<div id="ui-layer"></div>';
  const uiLayer = document.getElementById('ui-layer') as unknown as HTMLDivElement;
  const elements = new Map<string, HTMLElement>();
  const session = createGameSession(state);
  return {
    session,
    saves: createModuleBackedSaveRepository(),
    recordNotificationBookkeeping: next => session.unpublished.adopt(next, 'presentation-bookkeeping'),
    selection: createSelectionStore(),
    renderLoop: fakeRenderer(),
    warmMapAssets: vi.fn(() => Promise.resolve()),
    inputDevices: mapInputDevices,
    panelViews,
    initializePlatform: () => Promise.resolve(),
    audio: fakeAudio(),
    bus: new EventBus(),
    canvas: document.createElement('canvas'),
    uiLayer,
    documentRef: document,
    host: createPanelHost(uiLayer),
    router: { toggle: vi.fn(), open: vi.fn(), close: vi.fn(), closeGroup: vi.fn(), isOpen: vi.fn(() => false) },
    roundPresentationGate: new RoundPresentationGate(),
    advisorSystem: { check: vi.fn() },
    userSettingsStore: { getMasterVolume: () => 0.8, setMasterVolume: vi.fn(), refresh: vi.fn().mockResolvedValue({}) },
    turnFlow: {
      centerOnCurrentPlayer: vi.fn(),
      maybeShowCouncilInterrupt: vi.fn(),
      endTurn: vi.fn().mockResolvedValue(undefined),
      followEndTurns: vi.fn(() => () => {}),
      emitCurrentPlayerAudioSnapshot: vi.fn(),
      showRequiredChoicesIfNeeded: vi.fn(() => false),
    },
    mapInteraction: { handleHexTap: vi.fn(), handleHexLongPress: vi.fn() },
    selectionController: { selectNextUnit: vi.fn(), selectUnit: vi.fn() },
    hud: fakeHud(),
    campaignEntry: {
      showStartSavePanel: vi.fn().mockResolvedValue(undefined),
      showGameModeSelection: vi.fn(),
      enterCampaignForE2E: vi.fn().mockResolvedValue(undefined),
      enterCampaign: vi.fn().mockResolvedValue(undefined),
    },
    ceremonies: { clearForNewGame: vi.fn() },
    getElementById: id => elements.get(id) ?? document.getElementById(id),
    showNotification: vi.fn(),
    foundCityAction: vi.fn(),
    maybeShowPendingHoardChoice: vi.fn(),
    maybeShowPendingGeneralChoice: vi.fn(),
    setNotifier: vi.fn(),
    focusNotificationTarget: vi.fn(),
    ...overrides,
  };
}

describe('GameSessionController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('createUI', () => {
    it('builds the game shell and places the anti-aircraft button', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);

      gameSession.createUI();

      expect(document.getElementById('hud')).not.toBeNull();
      expect(deps.hud.placeAirDefenseButton).toHaveBeenCalledTimes(1);
    });

    it('toggles the icon legend overlay open and closed', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);
      gameSession.createUI();

      const toggleButton = document.getElementById('btn-icon-legend') as HTMLButtonElement | null;
      expect(toggleButton).not.toBeNull();
      toggleButton!.click();
      const legend = document.getElementById('icon-legend');
      expect(legend).not.toBeNull();
      expect(toggleButton!.getAttribute('aria-expanded')).toBe('true');
      toggleButton!.click();
      expect(legend!.style.display).toBe('none');
      expect(toggleButton!.getAttribute('aria-expanded')).toBe('false');
    });
  });

  describe('pause-menu preference toggles publish to session subscribers (#1015)', () => {
    function openPauseMenu(state: GameState) {
      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);
      gameSession.createUI();
      const published: GameState[] = [];
      deps.session.subscribe(next => published.push(next));
      (document.getElementById('btn-pause-menu') as HTMLButtonElement).click();
      return { deps, published };
    }

    it('flipping Superweapons refreshes subscribers, because the HUD strategic-arsenal button is gated on it', () => {
      const state = makeFixture();
      owned(state, 'settings').superweapons = 'off';
      const { deps, published } = openPauseMenu(state);

      (document.querySelector('[data-superweapons-option="on"]') as HTMLButtonElement).click();

      expect(deps.session.getState().settings.superweapons).toBe('on');
      // RED before #1015: this write was silent, so the HUD kept hiding the button until an unrelated refresh.
      expect(published).toHaveLength(1);
      expect(published[0]).toBe(deps.session.getState());
    });

    it('changing the supply-warning preference also publishes', () => {
      const state = makeFixture();
      const { deps, published } = openPauseMenu(state);

      (document.querySelector('[data-supply-warning-option="off"]') as HTMLButtonElement).click();

      expect(deps.session.getState().settings.supplyWarningPreference).toBe('off');
      expect(published).toHaveLength(1);
    });

    it('#1199: a non-master audio setting write publishes (no silent in-place settings mutation)', () => {
      const state = makeFixture();
      const { deps, published } = openPauseMenu(state);
      const slider = document.querySelector('input[aria-label="Music volume"]') as HTMLInputElement;
      expect(slider).not.toBeNull();

      slider.value = '0.4';
      slider.dispatchEvent(new Event('input', { bubbles: true }));

      expect(deps.session.getState().settings.musicVolume).toBe(0.4);
      expect(published).toHaveLength(1);
      expect(published[0]).toBe(deps.session.getState());
    });

    it('#1995: Save Health lists the stored journal and clears it after confirmation, without touching the game', async () => {
      vi.mocked(saveManager.readInvariantJournal).mockResolvedValueOnce([
        { turn: 9, recordedAt: 1_700_000_000_000, violations: [{ invariant: 'unit-rosters', count: 1 }] },
      ]);
      const state = makeFixture();
      const { published } = openPauseMenu(state);
      const section = document.querySelector<HTMLElement>('[data-pause-section="save-health"]')!;
      await vi.waitFor(() => expect(section.textContent).toContain('unit-rosters ×1'));

      section.querySelector<HTMLButtonElement>('[data-invariant-journal-action="clear"]')!.click();
      expect(saveManager.clearInvariantJournal).not.toHaveBeenCalled();
      section.querySelector<HTMLButtonElement>('[data-invariant-journal-action="confirm-clear"]')!.click();

      await vi.waitFor(() => expect(section.textContent).toContain('No problems recorded'));
      expect(saveManager.clearInvariantJournal).toHaveBeenCalledTimes(1);
      expect(published).toHaveLength(0);
    });

    it('ignores stale pause-menu callbacks after playthroughId changes and ignores foreign outliner unit selection', () => {
      const state = { ...makeFixture(), playthroughId: 'pause-run-1' };
      let capturedOutlinerUnitSelect: ((unitId: string, pos: { q: number; r: number }) => void) | undefined;
      const deps = baseDeps(state, {
        panelViews: {
          ...panelViews,
          shell: {
            ...panelViews.shell,
            gameShell: (layer, opts) => {
              capturedOutlinerUnitSelect = opts.onSelectOutlinerUnit;
              return panelViews.shell.gameShell(layer, opts);
            },
          },
        },
      });
      const gameSession = createGameSessionController(deps);
      gameSession.createUI();
      (document.getElementById('btn-pause-menu') as HTMLButtonElement).click();

      const superweaponsOff = document.querySelector<HTMLButtonElement>('[data-superweapons-option="off"]')!;
      const next = { ...deps.session.getState(), playthroughId: 'pause-run-2' };
      deps.session.commit(next);

      superweaponsOff.click();
      expect(deps.session.getState()).toBe(next);

      const enemyUnit = Object.values(next.units).find(u => u.owner !== next.currentPlayer)!;
      capturedOutlinerUnitSelect!(enemyUnit.id, enemyUnit.position);
      expect(deps.selectionController.selectUnit).not.toHaveBeenCalled();
      expect(deps.renderLoop.camera.centerOn).not.toHaveBeenCalled();
    });
  });

  describe('startGame', () => {
    it('#2056 B4: routes the sound effects through the injected audio once the campaign starts', () => {
      const audio = fakeAudio();
      const gameSession = createGameSessionController(baseDeps(makeFixture(), { audio }));

      void gameSession.startGame().catch(() => {});

      expect(audio.routeSoundEffects).toHaveBeenCalledTimes(1);
      expect(vi.mocked(audio.start).mock.invocationCallOrder[0]).toBeLessThan(fixtureValue(vi.mocked(audio.routeSoundEffects).mock.invocationCallOrder[0]));
    });

    it('#2056 B4: warms the map art through the injected port with the campaign state, and returns its sprite promise', () => {
      const state = makeFixture();
      const spritesReady = Promise.resolve();
      const warmMapAssets = vi.fn(() => spritesReady);
      const gameSession = createGameSessionController(baseDeps(state, { warmMapAssets }));

      expect(gameSession.startGame()).toBe(spritesReady);
      expect(warmMapAssets).toHaveBeenCalledTimes(1);
      expect(warmMapAssets).toHaveBeenCalledWith(projectMapRenderView(state).assetDemand);
    });

    it('mounts the drawer, refreshes the map/HUD, autosaves, and starts the render loop', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);
      // Mirrors bootstrap.ts (#1199): startGame publishes through the session, so
      // the renderer then the HUD must be subscribers to observe the refresh.
      deps.session.subscribe(next => deps.renderLoop.setRenderView(projectMapRenderView(next)));
      deps.session.subscribe(() => deps.hud.update());

      // `startGame`'s returned promise is the (non-blocking, fire-and-forget)
      // sprite preload -- it never resolves under jsdom's fake image loading,
      // so every assertion below targets the synchronous work that completes
      // before that promise is returned, matching how the real caller
      // (CampaignEntryController) treats it as a background load, not
      // something to await before continuing.
      void gameSession.startGame();

      expect(deps.hud.ensureDrawerMounted).toHaveBeenCalledTimes(1);
      expect(deps.turnFlow.centerOnCurrentPlayer).toHaveBeenCalledTimes(1);
      expect(deps.renderLoop.setRenderView).toHaveBeenCalledWith(projectMapRenderView(state));
      expect(deps.hud.update).toHaveBeenCalledTimes(1);
      expect(deps.turnFlow.maybeShowCouncilInterrupt).toHaveBeenCalledTimes(1);
      expect(deps.maybeShowPendingHoardChoice).toHaveBeenCalledTimes(1);
      expect(deps.maybeShowPendingGeneralChoice).toHaveBeenCalledTimes(1);
      expect(saveManager.autoSave).toHaveBeenCalled();
      expect(deps.audio.start).toHaveBeenCalledTimes(1);
      expect(deps.advisorSystem.check).toHaveBeenCalledTimes(1);
      expect(deps.turnFlow.showRequiredChoicesIfNeeded).toHaveBeenCalledTimes(1);
      expect(deps.renderLoop.start).toHaveBeenCalledTimes(1);
    });

    it('autosaves when the page is hidden, so a reload or tab eviction keeps this turn (#1692)', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);
      void gameSession.startGame();
      vi.mocked(saveManager.autoSave).mockClear();

      const visibility = vi.spyOn(document, 'visibilityState', 'get');
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(saveManager.autoSave).not.toHaveBeenCalled();

      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(saveManager.autoSave).toHaveBeenCalledWith(deps.session.getState(), deps.session.getState());
      visibility.mockRestore();
    });

    it('reports a failed hidden-tab save when the player returns instead of swallowing it (#1881)', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      void createGameSessionController(deps).startGame();
      vi.mocked(saveManager.autoSave).mockClear();
      vi.mocked(saveManager.autoSave).mockRejectedValueOnce(new Error('quota'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const visibility = vi.spyOn(document, 'visibilityState', 'get');

      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve(); await Promise.resolve();
      expect(deps.showNotification).not.toHaveBeenCalledWith(expect.stringContaining('could not be saved'), 'warning');

      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('could not be saved'), 'warning');
      expect(warn).toHaveBeenCalled();
      visibility.mockRestore(); warn.mockRestore();
    });

    it('pagehide does not repeat a save already requested for the same state, and retries after a failure (#1881)', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      void createGameSessionController(deps).startGame();
      vi.mocked(saveManager.autoSave).mockClear();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

      // Earlier tests' controllers keep their document/window listeners, so count only this session's saves.
      const savesOf = (s: unknown) => vi.mocked(saveManager.autoSave).mock.calls.filter(([arg]) => arg === s).length;
      const first = deps.session.getState();

      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('pagehide'));
      expect(savesOf(first)).toBe(1);

      deps.session.commit({ ...first, turn: first.turn + 1 });
      const second = deps.session.getState();
      vi.mocked(saveManager.autoSave).mockImplementation(async s => { if (s === second) throw new Error('aborted'); });
      window.dispatchEvent(new Event('pagehide'));
      await Promise.resolve(); await Promise.resolve();
      window.dispatchEvent(new Event('pagehide'));
      expect(savesOf(second)).toBe(2);
      expect(deps.showNotification).not.toHaveBeenCalledWith(expect.stringContaining('could not be saved'), 'warning');
      visibility.mockRestore(); warn.mockRestore();
    });

    it('#1620 preloads the loyalty-pressure city-badge marker with the other map assets', async () => {
      const preloadSpy = vi.spyOn(loyaltyPressureBadgeMarker, 'preloadLoyaltyPressureBadgeMarker')
        .mockResolvedValue(undefined);
      const state = makeFixture();
      // The renderer's real warm-up, as main.ts hands it over (#2056 B4).
      const deps = baseDeps(state, { warmMapAssets: warmCampaignAssets });
      const gameSession = createGameSessionController(deps);

      void gameSession.startGame().catch(() => {});

      expect(preloadSpy).toHaveBeenCalledTimes(1);
      preloadSpy.mockRestore();
    });

    it('clears any previous game\'s ceremony/victory backlog before presenting this GameState (#993)', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);

      void gameSession.startGame();

      expect(deps.ceremonies.clearForNewGame).toHaveBeenCalledTimes(1);
    });

    it('wires input handlers only once across repeated calls', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);

      void gameSession.startGame();
      void gameSession.startGame();

      expect(deps.renderLoop.setTouchHandler).toHaveBeenCalledTimes(1);
    });

    it('#2056 B4: installs the map input through the injected devices, once, and hands the pinch state to the renderer', () => {
      const pinch = { isPinching: false };
      const inputDevices = {
        installPointer: vi.fn(() => pinch),
        installKeyboardShortcuts: vi.fn(),
        installKeyboardMapCursor: vi.fn(() => ({ hide: vi.fn(), dispose: vi.fn() })),
      };
      const deps = baseDeps(makeFixture(), { inputDevices });
      const gameSession = createGameSessionController(deps);

      void gameSession.startGame().catch(() => {});
      void gameSession.startGame().catch(() => {});

      expect(inputDevices.installPointer).toHaveBeenCalledTimes(1);
      expect(inputDevices.installPointer).toHaveBeenCalledWith(
        deps.canvas, deps.renderLoop.camera,
        { onHexTap: deps.mapInteraction.handleHexTap, onHexLongPress: deps.mapInteraction.handleHexLongPress },
        { canInteract: expect.any(Function) },
      );
      expect(deps.renderLoop.setTouchHandler).toHaveBeenCalledWith(pinch);
      expect(inputDevices.installKeyboardShortcuts).toHaveBeenCalledTimes(1);
      expect(inputDevices.installKeyboardShortcuts).toHaveBeenCalledWith(deps.documentRef, expect.any(Object), { canHandle: expect.any(Function) });
      expect(inputDevices.installKeyboardMapCursor).toHaveBeenCalledTimes(1);
      expect(inputDevices.installKeyboardMapCursor).toHaveBeenCalledWith(expect.objectContaining({ target: deps.documentRef }));
    });

    it('routes a canvas tap through MapInteractionController.handleHexTap and a right-click through handleHexLongPress', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);
      void gameSession.startGame();

      deps.canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 10, clientY: 10 }));
      deps.canvas.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 10, clientY: 10 }));
      expect(deps.mapInteraction.handleHexTap).toHaveBeenCalledTimes(1);

      deps.canvas.dispatchEvent(new MouseEvent('contextmenu', { clientX: 10, clientY: 10 }));
      expect(deps.mapInteraction.handleHexLongPress).toHaveBeenCalledTimes(1);
    });

    it('ends the turn through the keyboard shortcut wiring', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);
      void gameSession.startGame();

      deps.documentRef.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }));

      expect(deps.turnFlow.endTurn).toHaveBeenCalledTimes(1);
    });

    it('shows the End Turn button busy for a turn that the idle-units warning started', () => {
      const deps = baseDeps(makeFixture());
      let show!: (pending: Promise<void>) => void;
      vi.mocked(deps.turnFlow.followEndTurns).mockImplementation(listener => { show = listener; return () => {}; });
      createGameSessionController(deps).createUI();

      show(new Promise<void>(() => {}));

      const button = deps.uiLayer.querySelector<HTMLButtonElement>('button[aria-label="End Turn"]');
      expect(button?.disabled).toBe(true);
      expect(button?.getAttribute('aria-busy')).toBe('true');
    });

    it('hides the keyboard map cursor when loading a different campaign with the same currentPlayer', () => {
      const hide = vi.fn();
      const inputDevices = {
        installPointer: vi.fn(() => ({ isPinching: false })),
        installKeyboardShortcuts: vi.fn(),
        installKeyboardMapCursor: vi.fn(() => ({ hide, dispose: vi.fn() })),
      };
      const first = { ...makeFixture(), playthroughId: 'campaign-a' };
      const deps = baseDeps(first, { inputDevices });
      const gameSession = createGameSessionController(deps);

      void gameSession.startGame().catch(() => {});
      hide.mockClear();

      deps.session.commit({ ...deps.session.getState(), turn: 2 });
      expect(hide).not.toHaveBeenCalled();

      deps.session.commit({ ...deps.session.getState(), playthroughId: 'campaign-b' });
      expect(hide).toHaveBeenCalledTimes(1);
    });

    it('closes the desktop outliner when switching campaigns with the same currentPlayer', () => {
      const close = vi.fn();
      const first = { ...makeFixture(), playthroughId: 'outliner-campaign-a' };
      const deps = baseDeps(first, {
        panelViews: {
          ...panelViews,
          shell: {
            ...panelViews.shell,
            gameShell: (layer, opts) => {
              const shell = panelViews.shell.gameShell(layer, opts);
              opts.onOutlinerReady?.({
                toggle: vi.fn(() => true),
                close,
                render: vi.fn(),
                isOpen: vi.fn(() => true),
              });
              return shell;
            },
          },
        },
      });
      const gameSession = createGameSessionController(deps);
      gameSession.createUI();
      void gameSession.startGame().catch(() => {});
      close.mockClear();

      deps.session.commit({ ...deps.session.getState(), playthroughId: 'outliner-campaign-b' });

      expect(close).toHaveBeenCalledTimes(1);
    });

    it('does not show a failed hidden-tab save warning from a previous campaign after switching campaigns', async () => {
      const first = { ...makeFixture(), playthroughId: 'bg-save-a' };
      const deps = baseDeps(first);
      void createGameSessionController(deps).startGame();
      vi.mocked(saveManager.autoSave).mockClear();
      vi.mocked(saveManager.autoSave).mockRejectedValueOnce(new Error('quota'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const visibility = vi.spyOn(document, 'visibilityState', 'get');

      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();

      deps.session.commit({ ...deps.session.getState(), playthroughId: 'bg-save-b' });
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));

      expect(deps.showNotification).not.toHaveBeenCalledWith(expect.stringContaining('could not be saved'), 'warning');
      visibility.mockRestore();
      warn.mockRestore();
    });

    it('ignores settle and journey keyboard shortcuts when the selected unit belongs to another civilization', () => {
      const state = makeFixture();
      const enemyUnit = Object.values(state.units).find(u => u.owner !== state.currentPlayer);
      expect(enemyUnit).toBeDefined();
      const enemySettlerId = enemyUnit!.id;
      owned(state.units, enemySettlerId).type = 'settler';

      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);
      void gameSession.startGame();
      deps.selection.setSelectedUnitId(enemySettlerId);

      deps.documentRef.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true }));
      deps.documentRef.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true }));

      expect(deps.foundCityAction).not.toHaveBeenCalled();
      expect(deps.selection.getPendingIntent()).toEqual({ kind: 'none' });
    });
  });

  describe('init', () => {
    it('builds the notifier, publishes it, and shows the start/save panel outside e2e mode', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);

      await gameSession.init();

      expect(deps.setNotifier).toHaveBeenCalledTimes(1);
      const publishedNotifier = fixtureValue(vi.mocked(deps.setNotifier).mock.calls[0])[0];
      expect(typeof publishedNotifier.toast).toBe('function');
      expect(deps.campaignEntry.showStartSavePanel).toHaveBeenCalledTimes(1);
    });

    it('#2056 B4: waits for the platform startup before it builds the UI', async () => {
      let platformReady = (): void => {};
      const initializePlatform = vi.fn(() => new Promise<void>(resolve => { platformReady = resolve; }));
      const deps = baseDeps(makeFixture(), { initializePlatform });
      const init = createGameSessionController(deps).init();

      await Promise.resolve();
      expect(initializePlatform).toHaveBeenCalledTimes(1);
      expect(document.getElementById('game-shell')).toBeNull();

      platformReady();
      await init;
      expect(document.getElementById('game-shell')).not.toBeNull();
      expect(deps.setNotifier).toHaveBeenCalledTimes(1);
    });

    it('#2056 B4: a dev harness entry replaces the start/save panel and supplies its victory section', async () => {
      const state = makeFixture();
      const section: VictoryProgressSection = { title: 'Freight study', subtitle: 'Scenario', rows: [] };
      const enterRequestedCampaign = vi.fn<GameSessionDevHarness['enterRequestedCampaign']>(async ctx => {
        await ctx.enterCampaign(state, 'Scenario: test');
        ctx.selectUnit('trader-1');
        return { victoryProgress: () => section };
      });
      const deps = baseDeps(state, { devHarness: async () => ({ enterRequestedCampaign }) });
      const gameSession = createGameSessionController(deps);

      await gameSession.init();

      expect(enterRequestedCampaign).toHaveBeenCalledWith(expect.any(Object), window.location.search);
      expect(deps.campaignEntry.enterCampaign).toHaveBeenCalledWith(state, 'Scenario: test');
      expect(deps.selectionController.selectUnit).toHaveBeenCalledWith('trader-1');
      expect(deps.campaignEntry.showStartSavePanel).not.toHaveBeenCalled();
      expect(gameSession.getVictoryProgressSection(state, state.currentPlayer)).toBe(section);
    });

    it('#2056 B4: a dev harness that enters nothing falls through to the start/save panel', async () => {
      const state = makeFixture();
      const enterRequestedCampaign = vi.fn<GameSessionDevHarness['enterRequestedCampaign']>().mockResolvedValue(undefined);
      const deps = baseDeps(state, { devHarness: async () => ({ enterRequestedCampaign }) });
      const gameSession = createGameSessionController(deps);

      await gameSession.init();

      expect(enterRequestedCampaign).toHaveBeenCalledTimes(1);
      expect(deps.campaignEntry.showStartSavePanel).toHaveBeenCalledTimes(1);
      expect(gameSession.getVictoryProgressSection(state, state.currentPlayer)).toBeUndefined();
    });

    it('wires a window resize listener that resizes the canvas', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const gameSession = createGameSessionController(deps);

      await gameSession.init();
      window.dispatchEvent(new Event('resize'));

      expect(deps.renderLoop.resizeCanvas).toHaveBeenCalledTimes(1);
    });

    it('writes the compressed emergency capsule synchronously on hidden/pagehide, deduplicates, skips unpublished partial rounds, and reports truthful failure warnings (#2458)', async () => {
      const localStore: Record<string, string> = {};
      vi.stubGlobal('localStorage', {
        getItem: (k: string) => localStore[k] ?? null,
        setItem: (k: string, v: string) => { localStore[k] = v; },
        removeItem: (k: string) => { delete localStore[k]; },
      });
      const state = makeFixture();
      const deps = baseDeps(state);
      const syncSpy = vi.spyOn(deps.saves, 'saveEmergencyCapsuleSync');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const visibility = vi.spyOn(document, 'visibilityState', 'get');

      try {
        void createGameSessionController(deps).startGame();
        syncSpy.mockClear();
        vi.mocked(saveManager.autoSave).mockClear();

        // 1. Synchronous capture happens immediately on hidden (before any microtask) and deduplicates on pagehide
        visibility.mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        expect(syncSpy).toHaveBeenCalledTimes(1);
        expect(localStore[saveManager.EMERGENCY_AUTOSAVE_KEY]?.startsWith('CQEC1:')).toBe(true);
        window.dispatchEvent(new Event('pagehide'));
        expect(syncSpy).toHaveBeenCalledTimes(1);

        // 2. Unpublished partial round (unpublished.adopt with next turn) must NOT be persisted on hidden/pagehide
        const sessionHandle = deps.session as ReturnType<typeof createGameSession>;
        const unpublishedPartial = { ...deps.session.getState(), turn: state.turn + 1 };
        sessionHandle.unpublished.adopt(unpublishedPartial, 'presentation-deferred');
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('pagehide'));
        expect(syncSpy).toHaveBeenCalledTimes(1);
        expect(vi.mocked(saveManager.autoSave).mock.calls.some(([arg]) => arg === unpublishedPartial)).toBe(false);

        // 3. Suppressed round presentation gate (veiled hot-seat handoff) must NOT persist
        deps.session.commit({ ...state, turn: state.turn + 2 });
        deps.roundPresentationGate.suppress();
        document.dispatchEvent(new Event('visibilitychange'));
        expect(syncSpy).toHaveBeenCalledTimes(1);
        deps.roundPresentationGate.resume();

        // 4. Quota failure on both sync emergency capture and hidden IndexedDB save surfaces truthful warning on return
        syncSpy.mockReturnValueOnce({
          ok: false,
          code: 'quota-exceeded',
          message: 'quota exceeded',
          latencyMs: 1,
        });
        vi.mocked(saveManager.autoSave).mockRejectedValueOnce(new Error('quota'));
        document.dispatchEvent(new Event('visibilitychange'));
        expect(syncSpy).toHaveBeenCalledTimes(2);
        await Promise.resolve();
        await Promise.resolve();

        visibility.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        expect(deps.showNotification).toHaveBeenCalledWith(
          'Progress could not be saved while the game was in the background. Save your game from the menu.',
          'warning',
        );

        // 5. Restoring the tab while veiled (handoff curtain active) must NOT leak background-save toasts (#2471)
        vi.mocked(deps.showNotification).mockClear();
        visibility.mockReturnValue('hidden');
        syncSpy.mockReturnValueOnce({
          ok: false,
          code: 'quota-exceeded',
          message: 'quota exceeded',
          latencyMs: 1,
        });
        vi.mocked(saveManager.autoSave).mockRejectedValueOnce(new Error('quota'));
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
        await Promise.resolve();

        deps.roundPresentationGate.suppress();
        visibility.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        expect(deps.showNotification).not.toHaveBeenCalled();
        deps.roundPresentationGate.resume();
      } finally {
        vi.unstubAllGlobals();
        visibility.mockRestore();
        warn.mockRestore();
      }
    });
  });
});
