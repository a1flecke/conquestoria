import { makeSpyFixture, type SpyFixtureOverrides } from '../../helpers/espionage-mission';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { spriteArt } from '../../helpers/sprite-art';
import { panelViews } from '@/adapters/ui/panel-views';
import { EventBus } from '@/kernel/event-bus';
import { createGameSession } from '@/application/game-session';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { createEmptyPirateState, type PirateFactionState } from '@/core/pirate-state';
import { createEmptyAutonomyCivState } from '@/core/autonomy-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { ENQUEUE_DENIAL_MESSAGES } from '@/domain/cities/production-queue.view';
import { beginCityMaterialOccurrence } from '@/domain/production/city-materials.commands';
import { getRushBuyQuote } from '@/domain/economy/economy.queries';
import type { CityPanelCallbacks } from '@/application/panel-views-port';
import { createEspionageCivState, DEBRIEF_DENIAL_MESSAGES, DEBRIEF_TURNS, START_MISSION_FAILURE_MESSAGES, SWEEP_DENIAL_MESSAGES } from '@/systems/espionage-system';
import type { PirateFocusTarget } from '@/systems/pirate-presentation';
import type { NotificationMapTarget } from '@/core/notification-log';
import type { CouncilTalkLevel, GameState, HexCoord } from '@/core/types';
import { GRAND_CONTEST_REFUSAL_COPY } from '@/domain/victory/grand-contest-actions.queries';
import { entrant, ERA_8_TECHS, setActiveContest, setGold, setTechs } from '../../helpers/grand-contest-fixture';
import {
  createPanelActionsController,
  type PanelActionsControllerDeps,
} from '@/application/controllers/panel-actions-controller';
import { owned, ownedAll, ownedContest, ownedDiplomacy, ownedPirates } from '../../helpers/owned-state';

vi.mock('@/adapters/ui/pacing-debug-panel', () => ({ createPacingDebugPanel: vi.fn() }));
vi.mock('@/adapters/ui/bestiary-panel', () => ({ createBestiaryPanel: vi.fn() }));
vi.mock('@/adapters/ui/hall-of-fame-panel', () => ({ createHallOfFamePanel: vi.fn() }));
vi.mock('@/adapters/ui/wonder-atlas-panel', () => ({ createWonderAtlasPanel: vi.fn() }));
vi.mock('@/adapters/ui/pirate-waters-panel', () => ({ createPirateWatersPanel: vi.fn() }));
vi.mock('@/adapters/ui/pirate-headquarters-assault-panel', () => ({ createPirateHeadquartersAssaultPanel: vi.fn() }));
vi.mock('@/adapters/ui/notification-log-panel', () => ({ createNotificationLogPanel: vi.fn() }));
vi.mock('@/adapters/ui/diplomacy-panel', () => ({ createDiplomacyPanel: vi.fn() }));
vi.mock('@/adapters/ui/marketplace-panel', () => ({ createMarketplacePanel: vi.fn() }));
vi.mock('@/adapters/ui/wonder-panel', () => ({ createWonderPanel: vi.fn() }));
vi.mock('@/adapters/ui/city-overview-panel', () => ({ createCityOverviewPanel: vi.fn() }));
vi.mock('@/adapters/ui/council-panel', () => ({ createCouncilPanel: vi.fn() }));
vi.mock('@/adapters/ui/tech-panel', () => ({ createTechPanel: vi.fn() }));
vi.mock('@/adapters/ui/unit-stack-panel', () => ({ renderUnitStackPanel: vi.fn() }));
vi.mock('@/adapters/ui/network-intent-panel', () => ({ createNetworkIntentPanel: vi.fn(() => document.createElement('div')) }));
vi.mock('@/adapters/ui/network-panel', () => ({ createNetworkPanel: vi.fn(() => document.createElement('div')) }));
vi.mock('@/adapters/storage/save-manager', () => ({ saveSettings: vi.fn(() => Promise.resolve()) }));
vi.mock('@/adapters/ui/city-panel', () => ({ createCityPanel: vi.fn(), createCityPanelView: vi.fn() }));
vi.mock('@/adapters/ui/strategic-launch-flow', () => ({ createStrategicLaunchFlow: vi.fn() }));
vi.mock('@/adapters/ui/espionage-panel', () => ({
  createEspionagePanel: vi.fn(() => document.createElement('div')),
  getSpyMissionLabel: (mission: string) => `label:${mission}`,
}));

import { createPacingDebugPanel } from '@/adapters/ui/pacing-debug-panel';
import { createBestiaryPanel } from '@/adapters/ui/bestiary-panel';
import { createHallOfFamePanel } from '@/adapters/ui/hall-of-fame-panel';
import { createWonderAtlasPanel } from '@/adapters/ui/wonder-atlas-panel';
import { createPirateWatersPanel } from '@/adapters/ui/pirate-waters-panel';
import { createPirateHeadquartersAssaultPanel } from '@/adapters/ui/pirate-headquarters-assault-panel';
import { createNotificationLogPanel } from '@/adapters/ui/notification-log-panel';
import { createDiplomacyPanel } from '@/adapters/ui/diplomacy-panel';
import { createMarketplacePanel } from '@/adapters/ui/marketplace-panel';
import { createWonderPanel } from '@/adapters/ui/wonder-panel';
import { createCityOverviewPanel } from '@/adapters/ui/city-overview-panel';
import { createCouncilPanel } from '@/adapters/ui/council-panel';
import { createTechPanel } from '@/adapters/ui/tech-panel';
import { renderUnitStackPanel } from '@/adapters/ui/unit-stack-panel';
import { createNetworkIntentPanel } from '@/adapters/ui/network-intent-panel';
import { createNetworkPanel } from '@/adapters/ui/network-panel';
import { saveSettings } from '@/adapters/storage/save-manager';
import { createCityPanelView } from '@/adapters/ui/city-panel';
import { createStrategicLaunchFlow } from '@/adapters/ui/strategic-launch-flow';
import { hexKey } from '@/kernel/hex-utils';
import { hexDistance, hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { createEspionagePanel } from '@/adapters/ui/espionage-panel';
import { makeMet } from '../../helpers/viewer-knowledge-fixtures';
import { createModuleBackedSaveRepository } from '../../helpers/module-backed-save-repository';

function mockedCallArg<T = unknown>(mockFn: unknown, callIndex: number, argIndex: number): T {
  return fixtureValue((mockFn as ReturnType<typeof vi.fn>).mock.calls[callIndex])[argIndex] as T;
}

function makeFixture(seed = 'panel-actions-controller'): { state: WorkingState; aiCivId: string } {
  const state = createNewGame(undefined, seed, 'small');
  state.currentPlayer = 'player';
  const aiCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
  return { state, aiCivId };
}

/** Places a real player-owned unit of the given type at a position, for network-panel tests. */
function placeUnit(state: WorkingState, type: Parameters<typeof createUnit>[0], unitId: string, position: HexCoord): void {
  const idCounters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
  state.units[unitId] = { ...createUnit(type, 'player', position, idCounters), id: unitId };
  owned(state.civilizations, 'player').units.push(unitId);
}

function makeCity(id: string, overrides: Partial<NonNullable<GameState['cities'][string]>> = {}): NonNullable<GameState['cities'][string]> {
  return {
    id, name: `City ${id}`, owner: 'player', position: { q: 0, r: 0 },
    population: 1, food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0,
    ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost',
    unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
    ...overrides,
  };
}

/** Places a real player-owned spy in `state.espionage`, for espionage-panel tests. */
function placeSpy(state: WorkingState, spyId: string, overrides: SpyFixtureOverrides = {}): void {
  const spy = makeSpyFixture(spyId, 'player', overrides);
  const existing = state.espionage?.player ?? createEspionageCivState();
  state.espionage = { ...state.espionage, player: { ...existing, spies: { ...existing.spies, [spyId]: spy } } };
}

/** A coastal-enclave pirate faction adjacent to a real player unit, with intel already gathered. */
function addPirateFixture(state: WorkingState, hqPosition: HexCoord, unitPosition: HexCoord, unitId: string): void {
  owned(state, 'map').tiles[`${hqPosition.q},${hqPosition.r}`] = {
    coord: hqPosition, terrain: 'plains', elevation: 'lowland', resource: null,
    improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
  };
  owned(state, 'map').tiles[`${unitPosition.q},${unitPosition.r}`] = {
    coord: unitPosition, terrain: 'coast', elevation: 'lowland', resource: null,
    improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
  };
  const idCounters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
  state.units[unitId] = { ...createUnit('trireme', 'player', unitPosition, idCounters), id: unitId };
  owned(state.civilizations, 'player').units.push(unitId);
  state.pirates = createEmptyPirateState();
  ownedPirates(state).factions['pirate-1'] = {
    id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'raiding',
    maritimeStage: 3, notoriety: 2, shipIds: [],
    headquarters: { kind: 'coastal-enclave', position: hqPosition, integrity: 100, maxIntegrity: 100 },
    tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null,
    transitionGuards: { emittedEventKeys: [] },
  } satisfies PirateFactionState;
  owned(owned(state.civilizations, 'player'), 'visibility').tiles[`${hqPosition.q},${hqPosition.r}`] = 'visible';
  ownedPirates(state).intelByCiv.player = {
    'pirate-1': {
      factionId: 'pirate-1', level: 'sighted', discoveredRound: 1, lastUpdatedRound: 1,
      lastKnownHeadquarters: { kind: 'coastal-enclave', position: hqPosition, observedRound: 1, integrityBand: 'healthy' },
      knownBehavior: 'raiding', knownMaritimeStage: 3, observedUnitIds: [],
    },
  };
}

function makeDeps(state: GameState, overrides: Partial<PanelActionsControllerDeps> = {}) {
  const session = createGameSession(state);
  const deps = {
    session,
    saves: createModuleBackedSaveRepository(),
    bus: new EventBus(),
    uiLayer: document.createElement('div'),
    // The real adapter: its factories are this file's `vi.mock`s, so the assertions below see each call.
    panelViews,
    art: spriteArt,
    getElementById: vi.fn((id: string) => document.getElementById(id)),
    selection: {
      setPirateSelection: vi.fn(),
      getPirateSelection: vi.fn(() => ({ factionId: null, historyId: null })),
      getSelectedUnitId: vi.fn(() => null),
    },
    selectionController: { selectUnit: vi.fn(), deselectUnit: vi.fn(), startAutoExplore: vi.fn() },
    hud: { closeDrawer: vi.fn(), update: vi.fn() },
    audio: {
      playCue: vi.fn(),
      stopNaturalWonderAmbient: vi.fn(), startNaturalWonderCodexAmbient: vi.fn(), playNaturalWonderReplay: vi.fn(),
      stopPirateAmbience: vi.fn(), startPirateHeadquartersAmbience: vi.fn(),
    },
    renderLoop: {
      camera: { centerOn: vi.fn() }, setSelectedPirateFactionId: vi.fn(),
      applyPirateHeadquartersAssaultVisual: vi.fn(), setRenderView: vi.fn(), setHighlights: vi.fn(),
      setStrategicLaunchPreview: vi.fn(),
    },
    showNotification: vi.fn(),
    showEspionageCaptureChoice: vi.fn(),
    focusNotificationTarget: vi.fn(),
    focusPirateTarget: vi.fn(),
    applyPirateActionResult: vi.fn(),
    currentCiv: vi.fn(() => fixtureValue(session.getState().civilizations[session.getState().currentPlayer])),
    currentCivDef: vi.fn(() => undefined),
    diplomacyActions: {
      handleDiplomaticAction: vi.fn(),
      handleAcceptPeaceRequest: vi.fn(),
      handleRejectPeaceRequest: vi.fn(),
      handleAcceptTreatyProposal: vi.fn(),
      handleDeclineTreatyProposal: vi.fn(),
      handleBreakTreaty: vi.fn(),
      handleGiftGold: vi.fn(),
      handleSponsorFestival: vi.fn(),
      handleMinorCivReparations: vi.fn(),
      handleSendAid: vi.fn(),
      handleMinorCivWarPeace: vi.fn(),
      handleAppeaseFaction: vi.fn(() => state),
      handleConcedeToMovement: vi.fn(() => state),
      handleEstablishRoute: vi.fn(),
      handleDeclareWarGoal: vi.fn(),
      handleProposeSettlement: vi.fn(),
      handleAcceptSettlementOffer: vi.fn(),
      handleRejectSettlementOffer: vi.fn(),
    },
    executeUpgrade: vi.fn(() => false),
    router: { open: vi.fn() },
    ...overrides,
  };
  // Mirrors bootstrap.ts: the renderer and HUD are session subscribers, so handlers
  // publish through `commit`/`batch` instead of refreshing by hand (#1015).
  deps.session.subscribe(next => deps.renderLoop.setRenderView(projectMapRenderView(next)));
  deps.session.subscribe(() => deps.hud.update());
  return deps;
}

function build(state: GameState, overrides: Partial<PanelActionsControllerDeps> = {}) {
  const deps = makeDeps(state, overrides);
  const controller = createPanelActionsController(deps);
  return { deps, controller };
}

describe('PanelActionsController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('openPacingDebugPanel', () => {
    it('builds the panel from the current session state', () => {
      const { state } = makeFixture('pacing-debug');
      const { deps, controller } = build(state);

      controller.openPacingDebugPanel();

      expect(createPacingDebugPanel).toHaveBeenCalledWith(deps.uiLayer, deps.session.getState());
    });
  });

  describe('openBestiary', () => {
    it('resolves slayer names against the live session civ roster', () => {
      const { state, aiCivId } = makeFixture('bestiary');
      const { controller } = build(state);

      controller.openBestiary();

      const options = mockedCallArg<{ slayerNameFor: (id: string) => string }>(createBestiaryPanel, 0, 2);
      expect(options.slayerNameFor(aiCivId)).toBe(fixtureValue(state.civilizations[aiCivId]).name);
      expect(options.slayerNameFor('no-such-civ')).toBe('no-such-civ');
    });
  });

  describe('Victory progress lifecycle', () => {
    it('refreshes after an explicit un-published state write and disposes its subscription on close', () => {
      const { state } = makeFixture('victory-progress-lifecycle');
      const { deps, controller } = build(state);
      document.body.appendChild(deps.uiLayer);

      try {
        controller.openVictoryProgressPanel();
        expect(deps.uiLayer.querySelector('#victory-progress-panel')).toBeTruthy();

        const next = workingStateOf(deps.session.getState());
        next.dominationIntel = {
          player: {
            defeatsByCivId: {
              'ai-1': {
                civId: 'ai-1', civName: 'Recorded Rival', observedTurn: next.turn,
                defeatedById: 'player', source: 'participant',
              },
            },
            reportsByContenderId: {},
          },
        };
        deps.session.commit(next);
        controller.refreshVictoryProgressPanel();

        expect(deps.uiLayer.querySelector('#victory-progress-panel')?.textContent).toContain('Recorded Rival');
        controller.closeVictoryProgressPanel();
        expect(deps.uiLayer.querySelector('#victory-progress-panel')).toBeNull();

        deps.session.commit({ ...next, turn: next.turn + 1 });
        expect(deps.uiLayer.querySelector('#victory-progress-panel')).toBeNull();
      } finally {
        deps.uiLayer.remove();
      }
    });
  });

  describe('openHallOfFame', () => {
    it('builds the Hall of Fame for the current player and renders it', () => {
      const { state } = makeFixture('hall-of-fame');
      owned(state.civilizations, 'player').generalHistory = [
        { unitId: 'u1', generalDefinitionId: 'gen_caesar', spawnedTurn: 3,
          careerEvents: [{ type: 'spawned', turn: 3 }, { type: 'city-captured', turn: 6, cityId: 'c', cityName: 'Thebes' }] },
      ];
      const { deps, controller } = build(state);

      controller.openHallOfFame();

      expect(createHallOfFamePanel).toHaveBeenCalledTimes(1);
      expect(mockedCallArg(createHallOfFamePanel, 0, 0)).toBe(deps.uiLayer);
      const entries = mockedCallArg<Array<{ moments: Array<{ text: string }> }>>(createHallOfFamePanel, 0, 1);
      expect(entries).toHaveLength(1);
      expect(fixtureValue(entries[0]).moments.map(m => m.text)).toEqual(['captured Thebes']);
      const options = mockedCallArg<{ onClose: unknown }>(createHallOfFamePanel, 0, 2);
      expect(typeof options.onClose).toBe('function');
    });
  });

  describe('openWonderAtlas', () => {
    it('closes the drawer, stops ambient audio, and wires the atlas callbacks', () => {
      const { state } = makeFixture('wonder-atlas');
      const { deps, controller } = build(state);

      controller.openWonderAtlas('great-lighthouse');

      expect(deps.hud.closeDrawer).toHaveBeenCalledTimes(1);
      expect(deps.audio.stopNaturalWonderAmbient).toHaveBeenCalledWith('codex-page-hidden');
      const options = mockedCallArg<{
        onViewOnMap: (coord: HexCoord) => void;
        onOpenCity: (cityId: string) => void;
        onNaturalWonderPageShown: (id: string) => void;
        onNaturalWonderPageHidden: () => void;
        onNaturalWonderReplay: (id: string) => void;
      }>(createWonderAtlasPanel, 0, 2);

      options.onViewOnMap({ q: 3, r: 3 });
      expect(deps.renderLoop.camera.centerOn).toHaveBeenCalledWith({ q: 3, r: 3 });

      options.onOpenCity('nonexistent-city');
      expect(createCityPanelView).not.toHaveBeenCalled();

      options.onNaturalWonderPageShown('great-lighthouse');
      expect(deps.audio.startNaturalWonderCodexAmbient).toHaveBeenCalledWith('great-lighthouse');

      options.onNaturalWonderPageHidden();
      expect(deps.audio.stopNaturalWonderAmbient).toHaveBeenCalledTimes(2);

      options.onNaturalWonderReplay('great-lighthouse');
      expect(deps.audio.playNaturalWonderReplay).toHaveBeenCalledWith('great-lighthouse');
    });

    it('opens the founded city via the real openCityPanelForCity when one exists', () => {
      const { state } = makeFixture('wonder-atlas-city');
      state.cities['test-city'] = {
        id: 'test-city', name: 'Testopolis', owner: 'player', position: { q: 0, r: 0 },
        population: 1, food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0,
        ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost',
        unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
      };
      const { deps, controller } = build(state);

      controller.openWonderAtlas();
      const options = mockedCallArg<{ onOpenCity: (cityId: string) => void }>(createWonderAtlasPanel, 0, 2);
      options.onOpenCity('test-city');

      expect(createCityPanelView).toHaveBeenCalledWith(deps.uiLayer, state.cities['test-city'], deps.session.getState(), expect.anything());
    });
  });

  describe('openPirateWaters', () => {
    it('does not build a panel when no pirate intel or history is available', () => {
      const { state } = makeFixture('pirate-waters-unavailable');
      const { controller } = build(state);
      controller.openPirateWaters();
      expect(createPirateWatersPanel).not.toHaveBeenCalled();
    });

    it('renders with real presentation data and wires tribute/flotilla/focus callbacks', () => {
      const { state } = makeFixture('pirate-waters-available');
      addPirateFixture(state, { q: 5, r: 5 }, { q: 5, r: 4 }, 'attacker');
      owned(state.civilizations, 'player').gold = 99999;
      const { deps, controller } = build(state);

      controller.openPirateWaters();

      expect(createPirateWatersPanel).toHaveBeenCalledTimes(1);
      const options = mockedCallArg<{
        onFocus: (target: PirateFocusTarget) => void;
        onPayTribute: (factionId: string) => void;
        onSelectFaction: (factionId: string) => void;
      }>(createPirateWatersPanel, 0, 2);
      const presentation = mockedCallArg<{ factions: Array<{ factionId: string }> }>(createPirateWatersPanel, 0, 1);
      expect(presentation.factions.map(f => f.factionId)).toContain('pirate-1');

      options.onFocus({ kind: 'region', center: { q: 5, r: 5 }, radius: 1, label: 'x' });
      expect(deps.focusPirateTarget).toHaveBeenCalledTimes(1);

      options.onPayTribute('pirate-1');
      expect(deps.applyPirateActionResult).toHaveBeenCalledWith(expect.anything(), 'Pirate tribute paid.');
      // onPayTribute re-renders the panel -- a second createPirateWatersPanel call
      expect(createPirateWatersPanel).toHaveBeenCalledTimes(2);
    });

    it('clears pirate highlight and stops pirate ambience when #pirate-waters-panel is removed externally', async () => {
      const { state } = makeFixture('pirate-waters-external-detach');
      addPirateFixture(state, { q: 5, r: 5 }, { q: 5, r: 4 }, 'attacker');
      (createPirateWatersPanel as ReturnType<typeof vi.fn>).mockImplementationOnce((container: HTMLElement) => {
        const el = document.createElement('div');
        el.id = 'pirate-waters-panel';
        container.appendChild(el);
        return el;
      });
      const { deps, controller } = build(state);

      controller.openPirateWaters();
      expect(deps.renderLoop.setSelectedPirateFactionId).toHaveBeenCalledWith('pirate-1');
      expect(deps.audio.startPirateHeadquartersAmbience).toHaveBeenCalledWith('pirate-1');

      const panel = deps.uiLayer.querySelector('#pirate-waters-panel');
      expect(panel).not.toBeNull();
      panel!.remove();
      await Promise.resolve();

      expect(deps.renderLoop.setSelectedPirateFactionId).toHaveBeenLastCalledWith(null);
      expect(deps.audio.stopPirateAmbience).toHaveBeenCalledWith('panel-closed');
    });
  });

  describe('openPirateHeadquartersAssault', () => {
    it('shows a warning and never builds a panel when the assault is unavailable', () => {
      const { state } = makeFixture('assault-unavailable');
      const { deps, controller } = build(state);

      controller.openPirateHeadquartersAssault('no-such-faction', 'no-such-unit');

      expect(createPirateHeadquartersAssaultPanel).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.any(String), 'warning');
    });

    it('confirms a real assault: damages the target, refreshes, notifies, and reselects the unit', () => {
      const { state } = makeFixture('assault-ok');
      addPirateFixture(state, { q: 5, r: 5 }, { q: 5, r: 4 }, 'attacker');
      const fakePanel = { remove: vi.fn() };
      (createPirateHeadquartersAssaultPanel as ReturnType<typeof vi.fn>).mockReturnValue(fakePanel);
      const { deps, controller } = build(state);

      controller.openPirateHeadquartersAssault('pirate-1', 'attacker');

      expect(createPirateHeadquartersAssaultPanel).toHaveBeenCalledTimes(1);
      const options = mockedCallArg<{ onConfirm: () => void; onCancel: () => void }>(createPirateHeadquartersAssaultPanel, 0, 2);

      options.onConfirm();
      // A rapid second confirm click must be a no-op.
      options.onConfirm();

      expect(fakePanel.remove).toHaveBeenCalledTimes(1);
      expect(deps.renderLoop.applyPirateHeadquartersAssaultVisual).toHaveBeenCalledTimes(1);
      expect(deps.renderLoop.setRenderView).toHaveBeenCalled();
      expect(deps.hud.update).toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('Pirate enclave'), expect.any(String));
      expect(deps.selectionController.selectUnit).toHaveBeenCalledWith('attacker');
      // onConfirm always reopens the waters panel for the assaulted faction afterward
      expect(createPirateWatersPanel).toHaveBeenCalledTimes(1);
    });
  });

  describe('openNotificationLog', () => {
    it('appends the panel and wires city/wonder/read/close callbacks against real state', () => {
      const { state } = makeFixture('notification-log');
      state.cities['test-city'] = {
        id: 'test-city', name: 'Testopolis', owner: 'player', position: { q: 0, r: 0 },
        population: 1, food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0,
        ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost',
        unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
      };
      state.notificationLog = { player: [{ id: 'notification-1', message: 'Test', type: 'info', turn: state.turn, read: false }] };
      const fakePanel = document.createElement('div');
      const removeSpy = vi.spyOn(fakePanel, 'remove');
      (createNotificationLogPanel as ReturnType<typeof vi.fn>).mockReturnValue(fakePanel);
      const { deps, controller } = build(state);

      controller.openNotificationLog();

      expect(deps.uiLayer.contains(fakePanel)).toBe(true);
      const options = mockedCallArg<{
        onClose: () => void;
        onFocusTarget: (target: NotificationMapTarget) => void;
        onOpenCity: (cityId: string) => void;
        onMarkRead: (id: string) => void;
      }>(createNotificationLogPanel, 0, 1);

      options.onMarkRead('notification-1');
      expect(fixtureValue(deps.session.getState().notificationLog?.player?.[0]).read).toBe(true);

      options.onOpenCity('test-city');
      expect(createCityPanelView).toHaveBeenCalledWith(deps.uiLayer, state.cities['test-city'], deps.session.getState(), expect.anything());
      expect(removeSpy).toHaveBeenCalledTimes(1);

      controller.openNotificationLog();
      const secondOptions = mockedCallArg<{
        onClose: () => void;
      }>(createNotificationLogPanel, 1, 1);
      secondOptions.onClose();
      expect(removeSpy).toHaveBeenCalledTimes(2);

      controller.openNotificationLog();
      const thirdOptions = mockedCallArg<{
        onFocusTarget: (target: NotificationMapTarget) => void;
      }>(createNotificationLogPanel, 2, 1);
      thirdOptions.onFocusTarget({ kind: 'map', coord: { q: 1, r: 1 }, label: 'x' });
      expect(removeSpy).toHaveBeenCalledTimes(3);
      expect(deps.focusNotificationTarget).toHaveBeenCalledTimes(1);
    });

    it('shows a warning instead of opening a wonder panel for an unbuildable city', () => {
      const { state } = makeFixture('notification-log-wonder-fail');
      const { deps, controller } = build(state);

      controller.openNotificationLog();
      const options = mockedCallArg<{ onOpenWonderCity: (action: { cityId: string; wonderId: string }) => void }>(createNotificationLogPanel, 0, 1);

      options.onOpenWonderCity({ cityId: 'no-such-city', wonderId: 'great-lighthouse' });

      // openWonderPanelForCityId is now a real sibling function (phase 10b-c), not an
      // injected mock -- assert its visible effect (no wonder panel built) instead.
      expect(createWonderPanel).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.any(String), 'warning');
    });

    it('cancels the outside-click arming timer and removes the document listener when closed', () => {
      vi.useFakeTimers();
      const addSpy = vi.spyOn(document, 'addEventListener');
      const removeSpy = vi.spyOn(document, 'removeEventListener');
      try {
        const { state } = makeFixture('notification-log-outside-dismiss');
        const firstPanel = document.createElement('div');
        const secondPanel = document.createElement('div');
        (createNotificationLogPanel as ReturnType<typeof vi.fn>)
          .mockReturnValueOnce(firstPanel)
          .mockReturnValueOnce(secondPanel);
        const { deps, controller } = build(state);
        document.body.appendChild(deps.uiLayer);
        try {
          // Case 1: closed via onClose before the 100ms arming timer fires -> no document listener ever attached.
          controller.openNotificationLog();
          const firstOptions = mockedCallArg<{ onClose: () => void }>(createNotificationLogPanel, 0, 1);
          firstOptions.onClose();
          vi.advanceTimersByTime(150);
          const clickAddsAfterEarlyClose = addSpy.mock.calls.filter(([evt]) => evt === 'click').length;
          expect(clickAddsAfterEarlyClose).toBe(0);

          // Case 2: armed after 100ms, then closed via onClose -> document click listener is removed.
          controller.openNotificationLog();
          const secondOptions = mockedCallArg<{ onClose: () => void }>(createNotificationLogPanel, 1, 1);
          vi.advanceTimersByTime(150);
          const armedHandler = addSpy.mock.calls.find(([evt]) => evt === 'click')?.[1];
          expect(armedHandler).toBeTypeOf('function');

          secondOptions.onClose();
          expect(removeSpy).toHaveBeenCalledWith('click', armedHandler);
        } finally {
          deps.uiLayer.remove();
        }
      } finally {
        addSpy.mockRestore();
        removeSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('tears down a previous notification log panel and its click listener when reopened', () => {
      vi.useFakeTimers();
      const addSpy = vi.spyOn(document, 'addEventListener');
      const removeSpy = vi.spyOn(document, 'removeEventListener');
      try {
        const { state } = makeFixture('notification-log-reopen');
        const firstPanel = document.createElement('div');
        const secondPanel = document.createElement('div');
        (createNotificationLogPanel as ReturnType<typeof vi.fn>)
          .mockReturnValueOnce(firstPanel)
          .mockReturnValueOnce(secondPanel);
        const { deps, controller } = build(state);
        document.body.appendChild(deps.uiLayer);
        try {
          controller.openNotificationLog();
          vi.advanceTimersByTime(150);
          const firstHandler = addSpy.mock.calls.find(([evt]) => evt === 'click')?.[1];
          expect(firstHandler).toBeTypeOf('function');
          expect(deps.uiLayer.contains(firstPanel)).toBe(true);

          controller.openNotificationLog();
          expect(deps.uiLayer.contains(firstPanel)).toBe(false);
          expect(deps.uiLayer.contains(secondPanel)).toBe(true);
          expect(removeSpy).toHaveBeenCalledWith('click', firstHandler);
        } finally {
          deps.uiLayer.remove();
        }
      } finally {
        addSpy.mockRestore();
        removeSpy.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  describe('openDiplomacyPanel', () => {
    it('closes the drawer, removes any prior panel, and wires the action callback to diplomacyActions', () => {
      const { state } = makeFixture('diplomacy-panel');
      const { deps, controller } = build(state);

      controller.openDiplomacyPanel();

      expect(deps.hud.closeDrawer).toHaveBeenCalledTimes(1);
      expect(createDiplomacyPanel).toHaveBeenCalledTimes(1);
      const options = mockedCallArg<{ onAction: (civId: string, action: string) => void }>(createDiplomacyPanel, 0, 2);
      options.onAction('ai-1', 'declare_war');
      expect(deps.diplomacyActions.handleDiplomaticAction).toHaveBeenCalledWith('ai-1', 'declare_war');
    });
  });

  describe('openMarketplacePanel', () => {
    it('closes the drawer and selects/centers on a unit chosen from the panel', () => {
      const { state } = makeFixture('marketplace-panel');
      addPirateFixture(state, { q: 5, r: 5 }, { q: 5, r: 4 }, 'attacker');
      const { deps, controller } = build(state);

      controller.openMarketplacePanel();

      expect(deps.hud.closeDrawer).toHaveBeenCalledTimes(1);
      const options = mockedCallArg<{ onSelectUnit: (unitId: string) => void }>(createMarketplacePanel, 0, 2);
      options.onSelectUnit('attacker');

      expect(deps.selectionController.selectUnit).toHaveBeenCalledWith('attacker');
      expect(deps.renderLoop.camera.centerOn).toHaveBeenCalledWith(fixtureValue(state.units.attacker).position);
    });

    it('wires no purchase action and shows no purchase feedback (#1516)', () => {
      // The retired `onBuyResourceAccess` shape is gone from the panel options, so the live
      // controller has no callback that could commit a purchase or display a success toast.
      const { state } = makeFixture('marketplace-buy-blocked');
      const { deps, controller } = build(state);

      controller.openMarketplacePanel();
      const options = mockedCallArg<{ onBuyResourceAccess?: (sellerCivId: string, resource: string) => void }>(createMarketplacePanel, 0, 2);

      expect(options.onBuyResourceAccess).toBeUndefined();
      expect(deps.showNotification).not.toHaveBeenCalled();
    });

    it('rerenders the open panel from the committed state and stops after close', () => {
      const { state } = makeFixture('marketplace-refresh');
      const { deps, controller } = build(state);
      controller.openMarketplacePanel();
      expect(createMarketplacePanel).toHaveBeenCalledTimes(1);

      deps.session.commit({ ...deps.session.getState(), turn: deps.session.getState().turn + 1 });
      expect(createMarketplacePanel).toHaveBeenCalledTimes(2);
      expect(createMarketplacePanel).toHaveBeenLastCalledWith(deps.uiLayer, deps.session.getState(), expect.anything());

      mockedCallArg<{ onClose: () => void }>(createMarketplacePanel, 1, 2).onClose();
      deps.session.commit({ ...deps.session.getState(), turn: deps.session.getState().turn + 1 });
      expect(createMarketplacePanel).toHaveBeenCalledTimes(2);
    });

    it('does not resurrect the marketplace panel after external DOM removal and renders once on policy change', () => {
      const { state } = makeFixture('marketplace-external-detach');
      const mountedPanel = document.createElement('div');
      mountedPanel.id = 'marketplace-panel';
      (createMarketplacePanel as ReturnType<typeof vi.fn>).mockImplementation((uiLayer: HTMLElement) => {
        uiLayer.appendChild(mountedPanel);
        return mountedPanel;
      });
      const { deps, controller } = build(state);
      document.body.appendChild(deps.uiLayer);
      try {
        controller.openMarketplacePanel();
        expect(createMarketplacePanel).toHaveBeenCalledTimes(1);

        // Policy commit should re-render exactly once via session subscription (no duplicate manual render).
        const options = mockedCallArg<{ onSetFuelConservation: (policy: 'normal' | 'ration') => void }>(
          createMarketplacePanel,
          0,
          2,
        );
        options.onSetFuelConservation('ration');
        expect(createMarketplacePanel).toHaveBeenCalledTimes(2);

        // External teardown (e.g. Escape / closeGroup) removes the panel; subsequent commits must not reopen it.
        mountedPanel.remove();
        deps.session.commit({ ...deps.session.getState(), turn: deps.session.getState().turn + 1 });
        expect(createMarketplacePanel).toHaveBeenCalledTimes(2);
        expect(deps.uiLayer.querySelector('#marketplace-panel')).toBeNull();
      } finally {
        (createMarketplacePanel as ReturnType<typeof vi.fn>).mockReset();
        deps.uiLayer.remove();
      }
    });
  });

  describe('openWonderPanelForCityId', () => {
    it('does nothing when the city does not exist', () => {
      const { state } = makeFixture('wonder-panel-missing-city');
      const { controller } = build(state);

      controller.openWonderPanelForCityId('no-such-city');

      expect(createWonderPanel).not.toHaveBeenCalled();
    });

    it('builds the panel for a real owned city and removes it on close', () => {
      const { state } = makeFixture('wonder-panel-real-city');
      state.cities['test-city'] = {
        id: 'test-city', name: 'Testopolis', owner: 'player', position: { q: 0, r: 0 },
        population: 1, food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0,
        ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost',
        unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
      };
      const { deps, controller } = build(state);

      controller.openWonderPanelForCityId('test-city');

      expect(createWonderPanel).toHaveBeenCalledTimes(1);
      expect(mockedCallArg<string>(createWonderPanel, 0, 2)).toBe('test-city');

      const options = mockedCallArg<{ onClose: () => void }>(createWonderPanel, 0, 3);
      options.onClose();
      expect(deps.getElementById).toHaveBeenCalledWith('wonder-panel');
    });
  });

  describe('openCityOverviewPanel', () => {
    function makeOverviewCity(): NonNullable<GameState['cities'][string]> {
      return {
        id: 'test-city', name: 'Testopolis', owner: 'player', position: { q: 0, r: 0 },
        population: 1, food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0,
        ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost',
        unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
      };
    }

    it('closes the drawer, removes any prior panel, and opens the real city panel', () => {
      const { state } = makeFixture('city-overview');
      state.cities['test-city'] = makeOverviewCity();
      const { deps, controller } = build(state);

      controller.openCityOverviewPanel();

      expect(deps.hud.closeDrawer).toHaveBeenCalledTimes(1);
      const options = mockedCallArg<{ onOpenCity: (cityId: string) => void }>(createCityOverviewPanel, 0, 2);
      options.onOpenCity('test-city');
      expect(createCityPanelView).toHaveBeenCalledWith(deps.uiLayer, state.cities['test-city'], deps.session.getState(), expect.anything());
    });

    it('appeases a faction via diplomacyActions and re-renders the panel', () => {
      const { state } = makeFixture('city-overview-appease');
      state.cities['test-city'] = makeOverviewCity();
      const { deps, controller } = build(state);

      controller.openCityOverviewPanel();
      const options = mockedCallArg<{ onAppeaseFaction: (cityId: string) => void }>(createCityOverviewPanel, 0, 2);
      options.onAppeaseFaction('test-city');

      expect(deps.diplomacyActions.handleAppeaseFaction).toHaveBeenCalledWith('test-city');
      expect(createCityOverviewPanel).toHaveBeenCalledTimes(2);
    });
  });

  describe('openCouncilPanel', () => {
    it('closes the drawer and persists a talk-level change to live session settings', () => {
      const { state } = makeFixture('council-panel');
      const { deps, controller } = build(state);

      controller.openCouncilPanel();

      expect(deps.hud.closeDrawer).toHaveBeenCalledTimes(1);
      const options = mockedCallArg<{ onTalkLevelChange: (level: string) => void }>(createCouncilPanel, 0, 2);
      options.onTalkLevelChange('detailed');

      expect(deps.session.getState().settings.councilTalkLevel).toBe('detailed');
      expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ councilTalkLevel: 'detailed' }));
    });

    it('onTalkLevelChange publishes the new council talk level through session subscribers', () => {
      const { state } = makeFixture('council-talk-level');
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.openCouncilPanel();
      const options = mockedCallArg<{ onTalkLevelChange: (level: CouncilTalkLevel) => void }>(createCouncilPanel, 0, 2);
      options.onTalkLevelChange('chatty');

      expect(deps.session.getState().settings.councilTalkLevel).toBe('chatty');
      expect(listener).toHaveBeenCalled();
    });

    describe('onCardAction (pre-existing actionLabel cards)', () => {
      function openCouncilCardActionCallback(state: GameState, overrides: Partial<PanelActionsControllerDeps> = {}) {
        const { deps, controller } = build(state, overrides);
        controller.openCouncilPanel();
        const options = mockedCallArg<{ onCardAction: (cardId: string, action?: unknown) => void }>(createCouncilPanel, 0, 2);
        return { deps, onCardAction: options.onCardAction };
      }

      it('scout: starts auto-explore on the first idle, non-settler/worker unit and closes the panel', () => {
        const { state } = makeFixture('council-scout');
        const eligibleUnitId = fixtureValue(state.civilizations.player).units.find(unitId => {
          const unit = owned(state.units, unitId);
          return Boolean(unit && !unit.hasActed && unit.movementPointsLeft > 0 && unit.type !== 'settler');
        });
        expect(eligibleUnitId).toBeTruthy();
        const { deps, onCardAction } = openCouncilCardActionCallback(state);

        onCardAction('survey-frontier', { kind: 'scout' });

        expect(deps.selectionController.startAutoExplore).toHaveBeenCalledWith(eligibleUnitId);
      });

      it('scout: notifies instead of starting auto-explore when no unit is eligible', () => {
        const { state } = makeFixture('council-scout-none');
        for (const unit of ownedAll(state.units)) {
          unit.hasActed = true;
        }
        const { deps, onCardAction } = openCouncilCardActionCallback(state);

        onCardAction('survey-frontier', { kind: 'scout' });

        expect(deps.selectionController.startAutoExplore).not.toHaveBeenCalled();
        expect(deps.showNotification).toHaveBeenCalledWith('No units are ready to scout right now.', 'info');
      });

      it('open-city: opens the real city panel for the referenced city', () => {
        const { state } = makeFixture('council-open-city');
        state.cities['test-city'] = makeCity('test-city');
        owned(state.civilizations, 'player').cities.push('test-city');
        const { onCardAction } = openCouncilCardActionCallback(state);

        onCardAction('food-warning', { kind: 'open-city', cityId: 'test-city' });

        expect(createCityPanelView).toHaveBeenCalledWith(expect.anything(), state.cities['test-city'], expect.anything(), expect.anything());
      });

      it('open-city: notifies instead when the city is no longer owned by the player', () => {
        const { state } = makeFixture('council-open-city-foreign');
        state.cities['test-city'] = makeCity('test-city', { owner: 'ai-1' });
        const { deps, onCardAction } = openCouncilCardActionCallback(state);

        onCardAction('food-warning', { kind: 'open-city', cityId: 'test-city' });

        expect(createCityPanelView).not.toHaveBeenCalled();
        expect(deps.showNotification).toHaveBeenCalledWith('That city is no longer available.', 'warning');
      });

      it('open-quest: opens the diplomacy panel focused on the referenced minor civ', () => {
        const { state } = makeFixture('council-open-quest');
        const { onCardAction } = openCouncilCardActionCallback(state);

        onCardAction('quest-quest-1', { kind: 'open-quest', minorCivId: 'mc-sparta' });

        const diploOptions = mockedCallArg<{ focusMinorCivId?: string }>(createDiplomacyPanel, 0, 2);
        expect(diploOptions.focusMinorCivId).toBe('mc-sparta');
      });

      it('open-wonder: opens the wonder panel for the referenced city', () => {
        const { state } = makeFixture('council-open-wonder');
        state.cities['test-city'] = makeCity('test-city');
        const { onCardAction } = openCouncilCardActionCallback(state);

        onCardAction('wonder-test-city-oracle-of-delphi', { kind: 'open-wonder', cityId: 'test-city', wonderId: 'oracle-of-delphi' });

        expect(createWonderPanel).toHaveBeenCalledTimes(1);
        expect(mockedCallArg<string>(createWonderPanel, 0, 2)).toBe('test-city');
      });

      it('open-tech (#1237): closes the council panel and opens the tech panel', () => {
        const { state } = makeFixture('council-open-tech');
        const { deps, onCardAction } = openCouncilCardActionCallback(state);

        onCardAction('constraint-science', { kind: 'open-tech' });

        expect(deps.getElementById).toHaveBeenCalledWith('council-panel');
        expect(createTechPanel).toHaveBeenCalledTimes(1);
      });

      it('open-victory-progress (#1237): closes the council panel and opens the victory-progress panel via the router', () => {
        const { state } = makeFixture('council-open-victory-progress');
        const { deps, onCardAction } = openCouncilCardActionCallback(state);

        onCardAction('victory-domination', { kind: 'open-victory-progress' });

        expect(deps.getElementById).toHaveBeenCalledWith('council-panel');
        expect(deps.router.open).toHaveBeenCalledWith('victory-progress');
      });

      it('open-governance (#1374): closes the council panel and opens the governance panel via the router', () => {
        const { state } = makeFixture('council-open-governance');
        const { deps, onCardAction } = openCouncilCardActionCallback(state);

        onCardAction('governance-capacity', { kind: 'open-governance' });

        expect(deps.getElementById).toHaveBeenCalledWith('council-panel');
        expect(deps.router.open).toHaveBeenCalledWith('governance');
      });

      it('open-wonder: notifies instead when the city no longer exists', () => {
        const { state } = makeFixture('council-open-wonder-missing');
        const { deps, onCardAction } = openCouncilCardActionCallback(state);

        onCardAction('wonder-no-such-city-oracle-of-delphi', { kind: 'open-wonder', cityId: 'no-such-city', wonderId: 'oracle-of-delphi' });

        expect(createWonderPanel).not.toHaveBeenCalled();
        expect(deps.showNotification).toHaveBeenCalledWith('That city is no longer available.', 'warning');
      });
    });
  });

  describe('openTechPanel', () => {
    it('queues real research via the live civ tech state and refreshes the renderer/HUD', () => {
      const { state } = makeFixture('tech-panel-queue');
      const { deps, controller } = build(state);

      controller.openTechPanel();

      const options = mockedCallArg<{ onQueueResearch: (techId: string) => void }>(createTechPanel, 0, 2);
      options.onQueueResearch('fire');

      expect(fixtureValue(deps.session.getState().civilizations.player).techState.currentResearch).toBe('fire');
      expect(deps.renderLoop.setRenderView).toHaveBeenCalled();
      expect(deps.hud.update).toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('Fire'), 'info');
    });

    it('onQueueResearch publishes the queued tech through session subscribers', () => {
      const { state } = makeFixture('tech-panel-queue-publish');
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.openTechPanel();
      const options = mockedCallArg<{ onQueueResearch: (techId: string) => void }>(createTechPanel, 0, 2);
      options.onQueueResearch('writing');

      expect(fixtureValue(deps.session.getState().civilizations.player).techState.researchQueue).toContain('writing');
      expect(listener).toHaveBeenCalled();
    });

    it('reorders and removes queued research via the real research queue commands', () => {
      const { state } = makeFixture('tech-panel-reorder');
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
      owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'wheel'];
      const { deps, controller } = build(state);

      controller.openTechPanel();
      const options = mockedCallArg<{
        onMoveQueuedResearch: (fromIndex: number, toIndex: number) => void;
        onRemoveQueuedResearch: (index: number) => void;
      }>(createTechPanel, 0, 2);

      options.onMoveQueuedResearch(0, 1);
      expect(fixtureValue(deps.session.getState().civilizations.player).techState.researchQueue).toEqual(['wheel', 'writing']);

      options.onRemoveQueuedResearch(0);
      expect(fixtureValue(deps.session.getState().civilizations.player).techState.researchQueue).toEqual(['writing']);
    });

    it('#1755: cascades dependent tech removal and blocks prerequisite-violating reorders in the controller', () => {
      const { state } = makeFixture('tech-panel-prereq-cascade');
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
      owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'mathematics', 'wheel'];
      const { deps, controller } = build(state);

      controller.openTechPanel();
      const options = mockedCallArg<{
        onMoveQueuedResearch: (fromIndex: number, toIndex: number) => unknown;
        onRemoveQueuedResearch: (index: number) => unknown;
      }>(createTechPanel, 0, 2);

      // Moving mathematics ahead of writing violates prerequisites and must be a no-op.
      options.onMoveQueuedResearch(1, 0);
      expect(fixtureValue(deps.session.getState().civilizations.player).techState.researchQueue).toEqual(['writing', 'mathematics', 'wheel']);

      // Removing writing must also prune mathematics while preserving wheel.
      options.onRemoveQueuedResearch(0);
      expect(fixtureValue(deps.session.getState().civilizations.player).techState.researchQueue).toEqual(['wheel']);
    });

    it('#915: queue handlers return the freshly committed state for the panel to re-render', () => {
      const { state } = makeFixture('tech-panel-fresh-state');
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
      owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'wheel'];
      const { deps, controller } = build(state);

      controller.openTechPanel();
      const options = mockedCallArg<{
        onQueueResearch: (techId: string) => unknown;
        onMoveQueuedResearch: (fromIndex: number, toIndex: number) => unknown;
        onRemoveQueuedResearch: (index: number) => unknown;
      }>(createTechPanel, 0, 2);

      // Each handler must hand back the exact object session.commit() installed,
      // never void — the panel reopens from it instead of its captured reference.
      expect(options.onMoveQueuedResearch(0, 1)).toBe(deps.session.getState());
      expect(options.onRemoveQueuedResearch(0)).toBe(deps.session.getState());
      expect(options.onQueueResearch('pottery')).toBe(deps.session.getState());
    });
  });

  describe('openUnitStackPicker', () => {
    it('does nothing when the info panel is not present', () => {
      const { state } = makeFixture('unit-stack-missing-panel');
      const { deps, controller } = build(state, { getElementById: vi.fn(() => null) });

      controller.openUnitStackPicker({ q: 0, r: 0 }, ['attacker']);

      expect(renderUnitStackPanel).not.toHaveBeenCalled();
      expect(deps.getElementById).toHaveBeenCalledWith('info-panel');
    });

    it('opens the real city panel and deselects when a stacked unit opens its city', () => {
      const { state } = makeFixture('unit-stack-open-city');
      state.cities['test-city'] = {
        id: 'test-city', name: 'Testopolis', owner: 'player', position: { q: 0, r: 0 },
        population: 1, food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0,
        ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost',
        unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
      };
      const infoPanel = document.createElement('div');
      const { deps, controller } = build(state, { getElementById: vi.fn(() => infoPanel) });

      controller.openUnitStackPicker({ q: 0, r: 0 }, ['attacker']);

      expect(renderUnitStackPanel).toHaveBeenCalledTimes(1);
      const options = mockedCallArg<{ onOpenCity: (cityId: string) => void }>(renderUnitStackPanel, 0, 4);
      options.onOpenCity('test-city');

      expect(deps.selectionController.deselectUnit).toHaveBeenCalledTimes(1);
      expect(createCityPanelView).toHaveBeenCalledWith(deps.uiLayer, state.cities['test-city'], deps.session.getState(), expect.anything());
    });
  });

  describe('openNetworkIntentPanel', () => {
    it('shows a warning and builds no panel when autonomy is not activated', () => {
      const { state } = makeFixture('network-intent-inactive');
      placeUnit(state, 'cyber_unit', 'cyber-1', { q: 5, r: 4 });
      const { deps, controller } = build(state);

      controller.openNetworkIntentPanel('cyber-1');

      expect(createNetworkIntentPanel).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.any(String), 'warning');
    });

    it('opens the Network panel directly for a drone controller source once autonomy is activated', () => {
      const { state } = makeFixture('network-intent-drone');
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['quantum-computing'];
      placeUnit(state, 'drone_controller', 'drone-1', { q: 5, r: 4 });
      const { controller } = build(state);

      controller.openNetworkIntentPanel('drone-1');

      expect(createNetworkIntentPanel).not.toHaveBeenCalled();
      expect(createNetworkPanel).toHaveBeenCalledTimes(1);
    });

    it('opens the intent panel for a real cyber unit source once autonomy is activated', () => {
      const { state } = makeFixture('network-intent-cyber');
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['quantum-computing'];
      placeUnit(state, 'cyber_unit', 'cyber-1', { q: 5, r: 4 });
      const { deps, controller } = build(state);

      controller.openNetworkIntentPanel('cyber-1');

      expect(createNetworkIntentPanel).toHaveBeenCalledTimes(1);
      expect(deps.uiLayer.children.length).toBeGreaterThan(0);
    });
  });

  describe('openNetworkPanel', () => {
    it('builds no panel when autonomy is not activated', () => {
      const { state } = makeFixture('network-panel-inactive');
      const { controller } = build(state);

      controller.openNetworkPanel();

      expect(createNetworkPanel).not.toHaveBeenCalled();
    });

    it('builds the panel from real network state once autonomy is activated and commits posture changes', () => {
      const { state } = makeFixture('network-panel-active');
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['quantum-computing'];
      state.autonomyByCiv = { player: createEmptyAutonomyCivState() };
      const { deps, controller } = build(state);

      controller.openNetworkPanel();

      expect(createNetworkPanel).toHaveBeenCalledTimes(1);
      const options = mockedCallArg<{ onPosture: (posture: string) => void }>(createNetworkPanel, 0, 1);
      options.onPosture('defensive');

      expect(createNetworkPanel).toHaveBeenCalledTimes(2);
      // requestAutonomyPosture stages the change as `pendingPosture`, applied on a later turn --
      // not an immediate `posture` mutation.
      expect(deps.session.getState().autonomyByCiv?.player?.pendingPosture).toEqual({ id: 'defensive', appliesOnTurn: state.turn + 1 });
    });
  });

  describe('openCityPanelForCity', () => {
    it('closes the drawer but builds no panel for a city the player does not own', () => {
      const { state, aiCivId } = makeFixture('city-panel-foreign');
      state.cities['foreign-city'] = makeCity('foreign-city', { owner: aiCivId });
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(state.cities['foreign-city']);

      expect(deps.hud.closeDrawer).toHaveBeenCalledTimes(1);
      expect(createCityPanelView).not.toHaveBeenCalled();
    });

    it('builds the panel for an owned city with the live session state', () => {
      const { state } = makeFixture('city-panel-owned');
      state.cities['test-city'] = makeCity('test-city');
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(state.cities['test-city']);

      expect(createCityPanelView).toHaveBeenCalledWith(deps.uiLayer, state.cities['test-city'], deps.session.getState(), expect.anything());
    });

    it('rerenders the open panel after a committed round and stops after close', () => {
      const { state } = makeFixture('city-panel-refresh');
      state.cities['test-city'] = makeCity('test-city');
      const view = {
        element: document.createElement('div'),
        update: vi.fn(),
        close: vi.fn(),
      };
      vi.mocked(createCityPanelView).mockReturnValue(view);
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(state.cities['test-city']);
      deps.session.commit({ ...deps.session.getState(), turn: deps.session.getState().turn + 1 });
      expect(view.update).toHaveBeenCalledWith(deps.session.getState());

      mockedCallArg<{ onClose: () => void }>(createCityPanelView, 0, 3).onClose();
      const callsBeforeClose = view.update.mock.calls.length;
      deps.session.commit({ ...deps.session.getState(), turn: deps.session.getState().turn + 1 });
      expect(view.update).toHaveBeenCalledTimes(callsBeforeClose);
      expect(view.close).toHaveBeenCalledTimes(1);
    });

    it('tracks replaced view.element across rerenders and unsubscribes when externally removed', () => {
      const { state } = makeFixture('city-panel-external-remove');
      state.cities['test-city'] = makeCity('test-city');
      const initialElement = document.createElement('div');
      const view = {
        element: initialElement,
        update: vi.fn(() => {
          // Real createCityPanelView tears down the old panel element and mounts a fresh one.
          view.element.remove();
          const replacement = document.createElement('div');
          deps.uiLayer.appendChild(replacement);
          view.element = replacement;
        }),
        close: vi.fn(() => view.element.remove()),
      };
      const { deps, controller } = build(state);
      vi.mocked(createCityPanelView).mockImplementation(() => {
        deps.uiLayer.appendChild(initialElement);
        return view;
      });
      try {
        controller.openCityPanelForCity(state.cities['test-city']);
        deps.session.commit({ ...deps.session.getState(), turn: deps.session.getState().turn + 1 });
        expect(view.update).toHaveBeenCalledTimes(1);
        expect(view.element).not.toBe(initialElement);

        // Second commit must still treat the replacement element as mounted (not closed!).
        deps.session.commit({ ...deps.session.getState(), turn: deps.session.getState().turn + 1 });
        expect(view.update).toHaveBeenCalledTimes(2);
        expect(view.close).not.toHaveBeenCalled();

        // External teardown (e.g. Escape / closeGroup) removes the current DOM node directly.
        view.element.remove();
        deps.session.commit({ ...deps.session.getState(), turn: deps.session.getState().turn + 1 });
        expect(view.update).toHaveBeenCalledTimes(2);
      } finally {
        vi.mocked(createCityPanelView).mockReset();
      }
    });

    it('Prepare Strategic Launch (#545 MR4/MR5): opens the flow, and a confirmed launch commits a real strike without calling SFX directly', () => {
      const { state, aiCivId } = makeFixture('city-panel-strategic-launch');
      const targetPos = { q: 1, r: 1 };
      state.cities['silo'] = makeCity('silo', { buildings: ['missile_silo'] });
      state.cities['target'] = makeCity('target', { owner: aiCivId, position: targetPos });
      owned(state.civilizations, aiCivId).cities = ['target'];
      owned(state.civilizations, 'player').strategicArsenal = 1;
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiCivId];
      owned(state.civilizations, 'player').visibility = { tiles: { [hexKey(targetPos)]: 'visible' }, lastSeen: {} };
      const { deps, controller } = build(state);
      const emitted: unknown[] = [];
      deps.bus.on('city:strategic-strike', payload => emitted.push(payload));

      controller.openCityPanelForCity(state.cities['silo']);
      const cityPanelOptions = mockedCallArg<{ onPrepareStrategicLaunch: (cityId: string) => void }>(createCityPanelView, 0, 3);
      cityPanelOptions.onPrepareStrategicLaunch('silo');

      expect(createStrategicLaunchFlow).toHaveBeenCalledWith(deps.uiLayer, deps.session.getState(), 'player', expect.anything());
      const flowOptions = mockedCallArg<{ onConfirmLaunch: (targetCityId: string) => void }>(createStrategicLaunchFlow, 0, 3);

      flowOptions.onConfirmLaunch('target');

      expect(fixtureValue(deps.session.getState().cities.target).hp).toBe(1);
      expect(fixtureValue(deps.session.getState().civilizations.player).strategicArsenal).toBe(0);
      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.relationships[aiCivId]).toBe(-60);
      expect(deps.showNotification).toHaveBeenCalledWith('Strategic strike launched.', 'warning');
      // #545 MR5: SFX now fires from the registrar, never directly from the controller.
      expect(deps.audio.playCue).not.toHaveBeenCalledWith('strategicStrike');
      expect(emitted).toEqual([{ cityId: 'target', recipientCivId: aiCivId, actorCivId: 'player', goldLost: expect.any(Number) }]);
    });

    it('queues real production via session.commit, publishes to subscribers, and returns the fresh state for the panel to re-render', () => {
      const { state } = makeFixture('city-panel-build');
      state.cities['test-city'] = makeCity('test-city');
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.openCityPanelForCity(state.cities['test-city']);
      const options = mockedCallArg<{ onBuild: (cityId: string, itemId: string) => GameState | void }>(createCityPanelView, 0, 3);
      const returned = options.onBuild('test-city', 'warrior');

      expect(fixtureValue(deps.session.getState().cities['test-city']).productionQueue).toContain('warrior');
      expect(returned).toBe(deps.session.getState());
      expect(deps.renderLoop.setRenderView).toHaveBeenCalled();
      expect(listener).toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('Warrior'), 'info');
    });

    it('#1220: a build the city may not queue shows the denial copy, queues nothing, and returns nothing to re-render', () => {
      const { state } = makeFixture('city-panel-build-denied');
      state.cities['test-city'] = makeCity('test-city');
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(state.cities['test-city']);
      const options = mockedCallArg<{ onBuild: (cityId: string, itemId: string) => GameState | void }>(createCityPanelView, 0, 3);
      const returned = options.onBuild('test-city', 'definitely-not-a-thing');

      expect(returned).toBeUndefined();
      expect(fixtureValue(deps.session.getState().cities['test-city']).productionQueue).not.toContain('definitely-not-a-thing');
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining(ENQUEUE_DENIAL_MESSAGES['unknown-item']), 'warning');
    });

    it('cycles to the next and previous city among the civ\'s real roster, recursively calling itself', () => {
      const { state } = makeFixture('city-panel-cycle');
      state.cities['city-a'] = makeCity('city-a');
      state.cities['city-b'] = makeCity('city-b');
      owned(state.civilizations, 'player').cities = ['city-a', 'city-b'];
      const { controller } = build(state);

      controller.openCityPanelForCity(state.cities['city-a']);
      const firstOptions = mockedCallArg<{ onNextCity: () => void }>(createCityPanelView, 0, 3);
      firstOptions.onNextCity();

      // The recursive self-call re-invokes createCityPanelView for city-b.
      expect(createCityPanelView).toHaveBeenCalledTimes(2);
      expect(mockedCallArg<{ id: string }>(createCityPanelView, 1, 1).id).toBe('city-b');

      const secondOptions = mockedCallArg<{ onPrevCity: () => void }>(createCityPanelView, 1, 3);
      secondOptions.onPrevCity();

      expect(createCityPanelView).toHaveBeenCalledTimes(3);
      expect(mockedCallArg<{ id: string }>(createCityPanelView, 2, 1).id).toBe('city-a');
    });

    it('wires onEstablishRoute, onAppeaseFaction, and onConcedeToMovement to diplomacyActions', () => {
      const { state } = makeFixture('city-panel-diplomacy');
      state.cities['test-city'] = makeCity('test-city');
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(state.cities['test-city']);
      const options = mockedCallArg<{
        onEstablishRoute: (caravanId: string) => void;
        onAppeaseFaction: (cityId: string) => void;
        onConcedeToMovement: (cityId: string) => void;
      }>(createCityPanelView, 0, 3);

      options.onEstablishRoute('caravan-1');
      expect(deps.diplomacyActions.handleEstablishRoute).toHaveBeenCalledWith('caravan-1');

      options.onAppeaseFaction('test-city');
      expect(deps.diplomacyActions.handleAppeaseFaction).toHaveBeenCalledWith('test-city');

      options.onConcedeToMovement('test-city');
      expect(deps.diplomacyActions.handleConcedeToMovement).toHaveBeenCalledWith('test-city');
    });

    it('does nothing when the selected unit has no real upgrade path available', () => {
      const { state } = makeFixture('city-panel-no-upgrade');
      state.cities['test-city'] = makeCity('test-city');
      placeUnit(state, 'settler', 'settler-1', { q: 0, r: 0 });
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(state.cities['test-city']);
      const options = mockedCallArg<{ onUpgradeUnit: (unitId: string) => void }>(createCityPanelView, 0, 3);
      options.onUpgradeUnit('settler-1');

      // `settler` has no `upgradesTo` in TRAINABLE_UNITS, so the real guard returns
      // before ever reaching the injected `executeUpgrade` dep.
      expect(deps.executeUpgrade).not.toHaveBeenCalled();
    });

    it('reassigns city focus via the real city-work command', () => {
      const { state } = makeFixture('city-panel-focus');
      state.cities['test-city'] = makeCity('test-city');
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(state.cities['test-city']);
      const options = mockedCallArg<{ onSetCityFocus: (cityId: string, focus: string) => unknown }>(createCityPanelView, 0, 3);
      options.onSetCityFocus('test-city', 'production');

      expect(fixtureValue(deps.session.getState().cities['test-city']).focus).toBe('production');
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('production'), 'info');
    });

    it('shows a warning instead of committing when the real rush-buy quote is unavailable', () => {
      const { state } = makeFixture('city-panel-rushbuy');
      state.cities['test-city'] = makeCity('test-city');
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(state.cities['test-city']);
      const options = mockedCallArg<CityPanelCallbacks>(createCityPanelView, 0, 3);
      options.onRushBuyActiveProduction?.('test-city', 0);

      // Empty production queue -> real getRushBuyQuote reports unavailable.
      expect(deps.showNotification).toHaveBeenCalledWith(expect.any(String), 'warning');
    });

    it('warns and keeps the current queue when the Buy callback refers to an old occurrence', () => {
      const { state } = makeFixture('city-panel-rushbuy');
      const city = makeCity('test-city', { productionQueue: ['workshop'] });
      state.cities[city.id] = city;
      owned(state.civilizations, 'player').cities = [city.id];
      owned(state.civilizations, 'player').gold = 500;
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(city);
      const options = mockedCallArg<CityPanelCallbacks>(createCityPanelView, 0, 3);
      const replacement = beginCityMaterialOccurrence(state, city.id);
      deps.session.commit(replacement);
      const committed = deps.session.getState();
      expect(getRushBuyQuote(committed, 'player', city.id)).toMatchObject({ available: true, occurrence: 1 });

      expect(options.onRushBuyActiveProduction?.(city.id, 0)).toBe(committed);
      expect(deps.session.getState()).toBe(committed);
      expect(deps.showNotification).toHaveBeenCalledWith('The city’s active production changed. Try again.', 'warning');
    });

    it('highlights real worker-buildable tiles and surfaces every toast from onFindResources', () => {
      const { state } = makeFixture('city-panel-find-resources');
      state.cities['test-city'] = makeCity('test-city');
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(state.cities['test-city']);
      const options = mockedCallArg<{
        onFindResources: (highlights: HexCoord[], toasts: Array<{ message: string; type: 'info' | 'warning' | 'success' }>) => void;
      }>(createCityPanelView, 0, 3);
      options.onFindResources([{ q: 1, r: 1 }, { q: 2, r: 2 }], [{ message: 'Found 2 resources', type: 'info' }]);

      expect(deps.renderLoop.setHighlights).toHaveBeenCalledWith([
        { coord: { q: 1, r: 1 }, type: 'worker-buildable' },
        { coord: { q: 2, r: 2 }, type: 'worker-buildable' },
      ]);
      expect(deps.showNotification).toHaveBeenCalledWith('Found 2 resources', 'info');
    });
  });

  describe('openEspionagePanel', () => {
    it('closes the drawer and builds the panel from real session state', () => {
      const { state } = makeFixture('espionage-panel-open');
      const { deps, controller } = build(state);

      controller.openEspionagePanel();

      expect(deps.hud.closeDrawer).toHaveBeenCalledTimes(1);
      expect(createEspionagePanel).toHaveBeenCalledWith(deps.session.getState(), expect.anything());
      expect(deps.uiLayer.children.length).toBeGreaterThan(0);
    });

    it('opens the existing verdict flow from a captured-agent row', () => {
      const { state } = makeFixture('espionage-captured-agents');
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      const options = mockedCallArg<{
        onShowCaptureChoice?: (spyId: string, spyOwner: string) => void;
      }>(createEspionagePanel, 0, 1);

      options.onShowCaptureChoice?.('enemy-spy', 'ai-1');

      expect(deps.showEspionageCaptureChoice).toHaveBeenCalledWith('enemy-spy', 'ai-1');
    });

    it('onAssignDefensive embeds the spy, removes the unit, and publishes through session subscribers', () => {
      const { state } = makeFixture('espionage-assign-defensive');
      state.cities['home-city'] = makeCity('home-city', { owner: 'player' });
      owned(state.civilizations, 'player').cities = ['home-city'];
      placeUnit(state, 'spy_scout', 'spy-1', { q: 0, r: 0 });
      placeSpy(state, 'spy-1');
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);
      vi.spyOn(window, 'prompt').mockImplementation((_msg, defaultValue) => defaultValue ?? null);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onAssignDefensive: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onAssignDefensive('spy-1');

      const updated = deps.session.getState();
      expect(updated.units['spy-1']).toBeUndefined();
      expect(fixtureValue(fixtureValue(updated.espionage!.player).spies['spy-1']).status).toBe('embedded');
      expect(deps.hud.update).toHaveBeenCalled();
      expect(listener).toHaveBeenCalled();
    });

    it('recalls a stationed spy via the real system call and reopens the panel through router', () => {
      const { state } = makeFixture('espionage-recall');
      placeSpy(state, 'spy-1', { status: 'stationed', targetCivId: 'ai-1', targetCityId: 'foreign-city' });
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onRecall: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onRecall('spy-1');

      expect(fixtureValue(fixtureValue(deps.session.getState().espionage!.player).spies['spy-1']).status).not.toBe('stationed');
      expect(deps.renderLoop.setRenderView).toHaveBeenCalled();
      expect(deps.router.open).toHaveBeenCalledWith('espionage');
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('recalled'), 'info');
    });

    it('onStartMission commits the started mission and publishes through session subscribers', () => {
      const { state } = makeFixture('espionage-start-mission-publish');
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['espionage-scouting'];
      placeSpy(state, 'spy-1', { status: 'stationed', targetCivId: 'ai-1', targetCityId: 'foreign-city' });
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);
      vi.spyOn(window, 'prompt').mockImplementation((_msg, defaultValue) => defaultValue ?? null);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onStartMission: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onStartMission('spy-1');

      expect(fixtureValue(fixtureValue(deps.session.getState().espionage!.player).spies['spy-1']).status).not.toBe('stationed');
      expect(listener).toHaveBeenCalled();
    });

    it('onRecall commits the recalled spy and publishes through session subscribers', () => {
      const { state } = makeFixture('espionage-recall-publish');
      placeSpy(state, 'spy-1', {
        status: 'on_mission', targetCivId: 'ai-1', targetCityId: 'foreign-city',
        currentMission: { type: 'scout_area', turnsRemaining: 1, turnsTotal: 1, targetCivId: 'ai-1', targetCityId: 'foreign-city' },
      });
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onRecall: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onRecall('spy-1');

      expect(listener).toHaveBeenCalled();
    });

    it('onDebriefAgent starts a debrief and publishes through session subscribers', () => {
      const { state } = makeFixture('espionage-debrief-publish');
      placeSpy(state, 'spy-1', { status: 'stationed', turnedBy: 'ai-1' });
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onDebriefAgent: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onDebriefAgent('spy-1');

      const spy = fixtureValue(deps.session.getState().espionage!.player).spies['spy-1'];
      expect(fixtureValue(spy).debriefUntilTurn).toBe(state.turn + DEBRIEF_TURNS);
      // A debrief takes time: nothing about the spy is revealed or cleared when it starts.
      expect(fixtureValue(spy).turnedBy).toBe('ai-1');
      expect(listener).toHaveBeenCalled();
      expect(deps.router.open).toHaveBeenCalledWith('espionage');
    });

    it('refuses a debrief with its typed copy and writes nothing', () => {
      const { state } = makeFixture('espionage-debrief-refused');
      placeSpy(state, 'spy-1', { status: 'embedded' });
      const { deps, controller } = build(state);
      const before = deps.session.getState();

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onDebriefAgent: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onDebriefAgent('spy-1');

      expect(deps.session.getState()).toBe(before);
      expect(deps.showNotification).toHaveBeenCalledWith(DEBRIEF_DENIAL_MESSAGES['not-stationed'], 'warning');
    });

    it('sweeps with a real seed and reports no enemy spies detected', () => {
      const { state } = makeFixture('espionage-sweep');
      placeSpy(state, 'spy-1', { status: 'embedded', targetCityId: 'test-city' });
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onSweep: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onSweep('spy-1');

      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('no enemy spies detected'), 'info');
      expect(deps.router.open).toHaveBeenCalledWith('espionage');
    });

    it('onSweep commits the sweep result, publishes through session subscribers, and still refreshes the panel', () => {
      const { state } = makeFixture('espionage-sweep-publish');
      placeSpy(state, 'sweeper-1', { status: 'embedded', targetCityId: 'test-city' });
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onSweep: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onSweep('sweeper-1');

      expect(deps.showNotification).toHaveBeenCalled();
      expect(listener).toHaveBeenCalled();
      expect(deps.getElementById).toHaveBeenCalledWith('espionage-panel');
      expect(deps.router.open).toHaveBeenCalledWith('espionage');
    });

    it('onSweep refuses a spy that is not guarding a city, with copy, and commits nothing', () => {
      const { state } = makeFixture('espionage-sweep-refused');
      placeSpy(state, 'spy-1', { status: 'idle' });
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onSweep: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onSweep('spy-1');

      expect(deps.showNotification).toHaveBeenCalledWith(SWEEP_DENIAL_MESSAGES['not-embedded'], 'warning');
      expect(listener).not.toHaveBeenCalled();
    });

    it('onSweep expels an infiltrator it catches and says so', () => {
      for (let turn = 1; turn <= 30; turn++) {
        const { state } = makeFixture(`espionage-sweep-expel-${turn}`);
        state.turn = turn;
        placeSpy(state, 'spy-1', { status: 'embedded', targetCityId: 'test-city', experience: 100 });
        const rivalId = Object.keys(state.civilizations).find(id => id !== 'player')!;
        const rivalEsp = state.espionage?.[rivalId] ?? createEspionageCivState();
        state.espionage = {
          ...state.espionage,
          [rivalId]: {
            ...rivalEsp,
            spies: {
              'spy-in': {
                id: 'spy-in', owner: rivalId, name: 'Agent in', unitType: 'spy_scout',
                targetCivId: 'player', targetCityId: 'test-city', position: null, infiltrationCityId: 'test-city',
                status: 'stationed', experience: 0, currentMission: null, cooldownTurns: 0,
                promotion: undefined, promotionAvailable: false, feedsFalseIntel: false,
              },
            },
          },
        };
        vi.mocked(createEspionagePanel).mockClear();
        const { deps, controller } = build(state);
        controller.openEspionagePanel();
        const options = mockedCallArg<{ onSweep: (spyId: string) => void }>(createEspionagePanel, 0, 1);
        options.onSweep('spy-1');
        if (fixtureValue(fixtureValue(deps.session.getState().espionage![rivalId]).spies['spy-in']).status !== 'cooldown') continue;
        expect(deps.showNotification).toHaveBeenCalledWith(
          'Sweep caught 1 enemy spy and expelled them from the city.', 'warning');
        return;
      }
      throw new Error('no sweep caught the infiltrator');
    });

    it('toggles cooldown mode for a real spy on cooldown', () => {
      const { state } = makeFixture('espionage-cooldown');
      placeSpy(state, 'spy-1', { status: 'cooldown', cooldownMode: 'stay_low' });
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onToggleCooldownMode: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onToggleCooldownMode('spy-1');

      expect(fixtureValue(fixtureValue(deps.session.getState().espionage!.player).spies['spy-1']).cooldownMode).toBe('passive_observe');
      expect(deps.router.open).toHaveBeenCalledWith('espionage');
    });

    it('does nothing when toggling cooldown mode for a spy that is not on cooldown', () => {
      const { state } = makeFixture('espionage-cooldown-guard');
      placeSpy(state, 'spy-1', { status: 'idle' });
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onToggleCooldownMode: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onToggleCooldownMode('spy-1');

      expect(fixtureValue(fixtureValue(deps.session.getState().espionage!.player).spies['spy-1']).status).toBe('idle');
      expect(deps.router.open).not.toHaveBeenCalled();
    });

    it('starts a real placed-spy mission chosen via window.prompt without prompting for a target', () => {
      const { state } = makeFixture('espionage-start-mission');
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['espionage-scouting'];
      placeSpy(state, 'spy-1', { status: 'stationed', targetCivId: 'ai-1', targetCityId: 'foreign-city' });
      const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('scout_area');
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onStartMission: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onStartMission('spy-1');

      // `scout_area` requires a placed spy, so the mission-choice prompt fires once
      // but the foreign-city-target prompt never does -- the spy's existing target is reused.
      expect(promptSpy).toHaveBeenCalledTimes(1);
      expect(fixtureValue(fixtureValue(deps.session.getState().espionage!.player).spies['spy-1']).currentMission?.type).toBe('scout_area');
      expect(deps.router.open).toHaveBeenCalledWith('espionage');
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('scout_area'), 'info');
      promptSpy.mockRestore();
    });

    // #1222: the stale-click regression. The panel rendered "Start Mission" for a stationed spy;
    // a double-activation (or any state change between render and click) invokes the same callback
    // again once the spy is already on a mission. That used to throw out of the click handler.
    it('warns instead of throwing when a stale Start Mission click reaches a spy that is no longer stationed (#1222)', () => {
      const { state } = makeFixture('espionage-stale-start-mission');
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['espionage-scouting'];
      placeSpy(state, 'spy-1', { status: 'stationed', targetCivId: 'ai-1', targetCityId: 'foreign-city' });
      const promptSpy = vi.spyOn(window, 'prompt').mockImplementation((_msg, defaultValue) => defaultValue ?? null);
      const { deps, controller } = build(state);
      const listener = vi.fn();

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onStartMission: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onStartMission('spy-1'); // the first click legitimately starts the mission
      expect(fixtureValue(fixtureValue(deps.session.getState().espionage!.player).spies['spy-1']).status).toBe('on_mission');

      deps.session.subscribe(listener);
      const before = deps.session.getState();
      vi.mocked(deps.showNotification).mockClear();
      promptSpy.mockClear();

      expect(() => options.onStartMission('spy-1')).not.toThrow(); // the stale second click

      expect(deps.showNotification).toHaveBeenCalledWith(START_MISSION_FAILURE_MESSAGES['spy-not-stationed'], 'warning');
      expect(deps.session.getState()).toBe(before);
      expect(listener).not.toHaveBeenCalled();
      expect(promptSpy).not.toHaveBeenCalled();
      promptSpy.mockRestore();
    });

    it('warns instead of throwing when the spy is recalled while the mission prompt is open (#1222)', () => {
      const { state } = makeFixture('espionage-recalled-mid-prompt');
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['espionage-scouting'];
      placeSpy(state, 'spy-1', { status: 'stationed', targetCivId: 'ai-1', targetCityId: 'foreign-city' });
      const { deps, controller } = build(state);
      const listener = vi.fn();
      const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => {
        const current = deps.session.getState();
        const esp = current.espionage!.player;
        deps.session.commit({
          ...current,
          espionage: {
            ...current.espionage,
            player: { ...fixtureValue(esp), spies: { ...fixtureValue(esp).spies, 'spy-1': { ...fixtureValue(fixtureValue(esp).spies['spy-1']), status: 'idle', currentMission: null } } },
          },
        });
        // Watch publications only from here: the recall above is the test's own write.
        deps.session.subscribe(listener);
        return 'scout_area';
      });

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onStartMission: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      vi.mocked(deps.showNotification).mockClear();

      expect(() => options.onStartMission('spy-1')).not.toThrow();

      expect(deps.showNotification).toHaveBeenCalledWith(START_MISSION_FAILURE_MESSAGES['spy-not-stationed'], 'warning');
      expect(deps.showNotification).not.toHaveBeenCalledWith(expect.stringContaining('started'), expect.anything());
      expect(fixtureValue(fixtureValue(deps.session.getState().espionage!.player).spies['spy-1']).status).toBe('idle');
      expect(fixtureValue(fixtureValue(deps.session.getState().espionage!.player).spies['spy-1']).currentMission).toBeNull();
      expect(listener).not.toHaveBeenCalled();
      promptSpy.mockRestore();
    });

    // #1780: a remote mission's target comes from a viewer-scoped picker, never a prompt that lists
    // every foreign city in the world.
    function remoteMissionFixture(seed: string): { state: GameState; aiCivId: string; otherAiId: string } {
      const { state, aiCivId } = makeFixture(seed);
      // A second rival the player never meets, cloned from the first so the record is complete.
      const otherAiId = 'ai-stranger';
      state.civilizations[otherAiId] = {
        ...structuredClone(state.civilizations[aiCivId]!), id: otherAiId, name: 'Strangers', cities: [], units: [],
      };
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['satellite-surveillance', 'cyber-intelligence'];
      for (const civ of ownedAll(state.civilizations)) civ.knownCivilizations = [];
      for (const key of Object.keys(fixtureValue(state.civilizations.player).visibility.tiles)) {
        owned(owned(state.civilizations, 'player'), 'visibility').tiles[key] = 'unexplored';
      }
      const known = makeCity('known-city', { owner: aiCivId, name: 'Knownville', position: { q: 2, r: 2 } });
      const unfound = makeCity('unfound-city', { owner: aiCivId, name: 'Hiddenburg', position: { q: 5, r: 5 } });
      const stranger = makeCity('stranger-city', { owner: otherAiId, name: 'Strangeport', position: { q: 8, r: 8 } });
      for (const city of [known, unfound, stranger]) {
        state.cities[city.id] = city;
        owned(state.civilizations, city.owner).cities = [city.id, ...state.civilizations[city.owner]!.cities];
      }
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(known.position)] = 'fog';
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(stranger.position)] = 'fog';
      makeMet(state, 'player', aiCivId);
      placeSpy(state, 'spy-1', { status: 'idle' });
      return { state, aiCivId, otherAiId };
    }

    it('opens a picker of met empires with found cities for an empire mission, and starts it on a choice (#1780)', () => {
      const { state, aiCivId, otherAiId } = remoteMissionFixture('espionage-remote-empire');
      const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('satellite_surveillance');
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      mockedCallArg<{ onStartMission: (spyId: string) => void }>(createEspionagePanel, 0, 1).onStartMission('spy-1');

      expect(promptSpy).toHaveBeenCalledTimes(1); // the mission choice only; no target prompt
      const picker = deps.uiLayer.querySelector('#espionage-target-picker')!;
      expect(picker).not.toBeNull();
      const choices = [...picker.querySelectorAll<HTMLButtonElement>('button[data-target-civ-id]')];
      expect(choices.map(button => button.dataset.targetCivId)).toEqual([aiCivId]);
      expect(choices[0]!.textContent).toBe(state.civilizations[aiCivId]!.name);
      expect(picker.textContent).not.toContain(otherAiId);
      expect(picker.textContent).not.toContain('Strangeport');

      choices[0]!.click();
      expect(deps.uiLayer.querySelector('#espionage-target-picker')).toBeNull();
      expect(fixtureValue(deps.session.getState().espionage!.player).spies['spy-1']!.currentMission)
        .toMatchObject({ type: 'satellite_surveillance', targetCivId: aiCivId, targetCityId: 'known-city' });
      promptSpy.mockRestore();
    });

    it('lists only found cities of met empires for a cyber attack (#1780)', () => {
      const { state } = remoteMissionFixture('espionage-remote-city');
      const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('cyber_attack');
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      mockedCallArg<{ onStartMission: (spyId: string) => void }>(createEspionagePanel, 0, 1).onStartMission('spy-1');

      const picker = deps.uiLayer.querySelector('#espionage-target-picker')!;
      const cityIds = [...picker.querySelectorAll<HTMLButtonElement>('button[data-target-city-id]')].map(b => b.dataset.targetCityId);
      expect(cityIds).toEqual(['known-city']);
      expect(picker.textContent).not.toContain('Hiddenburg');
      promptSpy.mockRestore();
    });

    it('shows an empty state and starts nothing when no rival is targetable; Cancel changes nothing (#1780)', () => {
      const { state } = remoteMissionFixture('espionage-remote-empty');
      for (const civ of ownedAll(state.civilizations)) civ.knownCivilizations = [];
      const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('signals_intercept');
      const { deps, controller } = build(state);
      const before = deps.session.getState();

      controller.openEspionagePanel();
      mockedCallArg<{ onStartMission: (spyId: string) => void }>(createEspionagePanel, 0, 1).onStartMission('spy-1');

      const picker = deps.uiLayer.querySelector('#espionage-target-picker')!;
      expect(picker.querySelector('[data-target-picker-empty]')).not.toBeNull();
      expect(picker.querySelectorAll('button[data-target-civ-id]')).toHaveLength(0);
      picker.querySelector<HTMLButtonElement>('[data-target-picker-cancel]')!.click();
      expect(deps.uiLayer.querySelector('#espionage-target-picker')).toBeNull();
      expect(deps.session.getState()).toBe(before);
      promptSpy.mockRestore();
    });

    it('refuses a picked target that stopped being earned before the click (#1780)', () => {
      const { state } = remoteMissionFixture('espionage-remote-stale-target');
      const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('satellite_surveillance');
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      mockedCallArg<{ onStartMission: (spyId: string) => void }>(createEspionagePanel, 0, 1).onStartMission('spy-1');
      const choice = deps.uiLayer.querySelector<HTMLButtonElement>('button[data-target-civ-id]')!;
      const current = deps.session.getState();
      deps.session.commit({
        ...current,
        cities: { ...current.cities, 'known-city': { ...current.cities['known-city']!, owner: 'player' } },
      });
      vi.mocked(deps.showNotification).mockClear();
      choice.click();

      expect(deps.showNotification).toHaveBeenCalledWith(START_MISSION_FAILURE_MESSAGES['target-unknown'], 'warning');
      expect(fixtureValue(deps.session.getState().espionage!.player).spies['spy-1']!.currentMission).toBeNull();
      promptSpy.mockRestore();
    });

    it('warns when the spy behind a stale Start Mission click no longer exists (#1222)', () => {
      const { state } = makeFixture('espionage-stale-missing-spy');
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['espionage-scouting'];
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onStartMission: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      const before = deps.session.getState();

      expect(() => options.onStartMission('spy-ghost')).not.toThrow();

      expect(deps.showNotification).toHaveBeenCalledWith(START_MISSION_FAILURE_MESSAGES['spy-not-found'], 'warning');
      expect(deps.session.getState()).toBe(before);
    });

    it('does not offer a placed-spy mission to an idle spy it could not start (#1222)', () => {
      const { state } = makeFixture('espionage-idle-spy-offer');
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['espionage-scouting'];
      placeSpy(state, 'spy-1', { status: 'idle', targetCivId: 'ai-1', targetCityId: 'foreign-city' });
      const promptSpy = vi.spyOn(window, 'prompt').mockImplementation((_msg, defaultValue) => defaultValue ?? null);
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onStartMission: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      expect(() => options.onStartMission('spy-1')).not.toThrow();

      expect(promptSpy).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(START_MISSION_FAILURE_MESSAGES['spy-not-stationed'], 'warning');
      expect(fixtureValue(fixtureValue(deps.session.getState().espionage!.player).spies['spy-1']).status).toBe('idle');
      promptSpy.mockRestore();
    });

    it('exfiltrates a stationed spy to a real capital with a free tile', () => {
      const { state } = makeFixture('espionage-exfiltrate');
      state.cities['capital-city'] = makeCity('capital-city');
      owned(state.civilizations, 'player').cities = ['capital-city'];
      placeSpy(state, 'spy-1', { status: 'stationed', unitType: 'spy_scout', targetCivId: 'ai-1', targetCityId: 'foreign-city' });
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onExfiltrate: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onExfiltrate('spy-1');

      const spies = fixtureValue(deps.session.getState().espionage!.player).spies;
      expect(spies['spy-1']).toBeUndefined();
      const exfiltrated = Object.values(spies).find(spy => spy.status === 'cooldown');
      expect(exfiltrated).toMatchObject({ cooldownTurns: 8, targetCivId: null });
      expect(fixtureValue(deps.session.getState().units[exfiltrated!.id]).position).toEqual(state.cities['capital-city'].position);
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('exfiltrated'), 'info');
    });

    it('exfiltrates into its own garrisoned capital, never onto the water beside it', () => {
      const { state } = makeFixture('espionage-exfiltrate-coastal');
      const capitalPos = { q: 5, r: 5 };
      const setTerrain = (coord: HexCoord, terrain: 'grassland' | 'ocean') => {
        owned(state, 'map').tiles[hexKey(coord)] = {
          coord, terrain, elevation: 'lowland', resource: null, improvement: 'none',
          owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
        };
      };
      setTerrain(capitalPos, 'grassland');
      for (const coord of hexNeighbors(capitalPos)) setTerrain(coord, 'ocean');
      for (const unit of Object.values(state.units)) {
        if (hexDistance(unit.position, capitalPos) <= 1) throw new Error('fixture tile is not clear');
      }
      state.cities['capital'] = makeCity('capital', { owner: 'player', position: capitalPos });
      owned(state.civilizations, 'player').cities = ['capital'];
      placeUnit(state, 'warrior', 'garrison-1', capitalPos);
      placeSpy(state, 'spy-1', { status: 'stationed', targetCivId: 'ai-1', targetCityId: 'foreign-city' });
      const { deps, controller } = build(state);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onExfiltrate: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onExfiltrate('spy-1');

      const spyUnits = Object.values(deps.session.getState().units).filter(unit => unit.type === 'spy_scout');
      expect(spyUnits.map(unit => unit.position)).toEqual([capitalPos]);
    });

    it('onExfiltrate spawns a fresh unit at the capital, updates espionage state, and publishes', () => {
      const { state } = makeFixture('espionage-exfiltrate-publish');
      owned(state, 'map').tiles['5,5'] = { ...draftOf(fixtureValue(state.map.tiles['5,5'])), terrain: 'grassland' };
      state.cities['capital'] = makeCity('capital', { owner: 'player', position: { q: 5, r: 5 } });
      owned(state.civilizations, 'player').cities = ['capital'];
      placeSpy(state, 'spy-1', { status: 'stationed' });
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onExfiltrate: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onExfiltrate('spy-1');

      const updated = deps.session.getState();
      expect(Object.values(updated.units).some(u => u.type === 'spy_scout')).toBe(true);
      expect(fixtureValue(updated.espionage!.player).spies['spy-1']).toBeUndefined();
      expect(listener).toHaveBeenCalled();
    });

    it('onUnembed spawns a fresh unit at the target city, updates espionage state, and publishes', () => {
      const { state } = makeFixture('espionage-unembed');
      state.cities['target-city'] = makeCity('target-city', { owner: 'ai-1', position: { q: 3, r: 3 } });
      placeSpy(state, 'spy-1', { status: 'embedded', targetCityId: 'target-city' });
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.openEspionagePanel();
      const options = mockedCallArg<{ onUnembed: (spyId: string) => void }>(createEspionagePanel, 0, 1);
      options.onUnembed('spy-1');

      const updated = deps.session.getState();
      expect(Object.values(updated.units).some(u => u.type === 'spy_scout')).toBe(true);
      expect(listener).toHaveBeenCalled();
    });
  });

  describe('openGrandContestPanel (#1693)', () => {
    function contestFixture(): WorkingState {
      const { state } = makeFixture('grand-contest-panel');
      state.settings = { ...state.settings, grandContests: 'on' };
      state.grandContests = { active: {}, history: {}, awards: [], nextOpenAfterTurn: 0 };
      setTechs(state, 'player', ERA_8_TECHS);
      setGold(state, 'player', 1000);
      setActiveContest(state, 'grand-exhibition', { closesAfterTurn: state.turn + 6, entrants: [entrant('player', 1000, 0)] });
      return state;
    }
    const quick = (deps: ReturnType<typeof build>['deps'], i: number) =>
      deps.uiLayer.querySelectorAll<HTMLButtonElement>('[data-action="contest-quick-donate"]')[i]!;

    it('builds nothing when contests are off', () => {
      const state = contestFixture();
      state.settings = { ...state.settings, grandContests: 'off' };
      const { deps, controller } = build(state);
      controller.openGrandContestPanel();
      expect(deps.uiLayer.querySelector('#grand-contest-panel')).toBeNull();
    });

    it.each(['seat', 'edition'])('rejects a quick gift after a change of %s', change => {
      const { deps, controller } = build(contestFixture());
      controller.openGrandContestPanel();
      const button = quick(deps, 0);
      const next = workingStateOf(deps.session.getState());
      if (change === 'seat') next.currentPlayer = 'ai-1';
      else ownedContest(next).edition++;
      deps.session.commit(next);
      const committed = deps.session.getState();
      button.click();
      expect(deps.session.getState()).toBe(committed);
    });

    it('a quick donation spends gold, publishes, and re-renders the bar', () => {
      const { deps, controller } = build(contestFixture());
      controller.openGrandContestPanel();
      const amount = Number(quick(deps, 0).dataset.amount);
      expect(amount).toBe(100); // bronze is 10% of 1000 wealth
      quick(deps, 0).click();

      const after = deps.session.getState();
      expect(fixtureValue(after.civilizations.player).gold).toBe(900);
      expect(Object.values(after.grandContests!.active)[0]!.entrants.player!.donated).toBe(100);
      expect(deps.renderLoop.setRenderView).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'map',
        viewerId: after.currentPlayer,
        revisionKey: projectMapRenderView(after).revisionKey,
      }));
      expect(deps.hud.update).toHaveBeenCalled();
      expect(deps.uiLayer.querySelectorAll('#grand-contest-panel')).toHaveLength(1);
      expect(deps.uiLayer.querySelector('[data-role="contest-row"]')!.textContent).toContain('100 gold given');
    });

    it('a refused custom amount shows the refusal copy and changes nothing', () => {
      const { deps, controller } = build(contestFixture());
      controller.openGrandContestPanel();
      const before = deps.session.getState();
      deps.uiLayer.querySelector<HTMLInputElement>('[data-role="contest-custom-amount"]')!.value = '5000';
      deps.uiLayer.querySelector<HTMLButtonElement>('[data-action="contest-custom-donate"]')!.click();
      expect(deps.uiLayer.querySelector('[data-role="contest-message"]')!.textContent).toBe(GRAND_CONTEST_REFUSAL_COPY['insufficient-gold']);
      expect(deps.session.getState()).toBe(before);
    });

    it('donates for the current seat in hot seat, never for "player"', () => {
      const state = contestFixture();
      const other = Object.keys(state.civilizations).find(id => id !== 'player')!;
      setTechs(state, other, ERA_8_TECHS);
      setGold(state, other, 2000);
      setActiveContest(state, 'grand-exhibition', {
        closesAfterTurn: state.turn + 6, entrants: [entrant('player', 1000, 0), entrant(other, 2000, 0)],
      });
      owned(state.civilizations, other).isHuman = true;
      state.currentPlayer = other;
      const { deps, controller } = build(state);
      controller.openGrandContestPanel();
      quick(deps, 0).click();
      const after = deps.session.getState();
      expect(after.civilizations[other]!.gold).toBe(1800);
      expect(fixtureValue(after.civilizations.player).gold).toBe(1000);
    });

    it('rejects a quick gift after a change of playthroughId', () => {
      const state = contestFixture();
      state.playthroughId = 'contest-run-1';
      const { deps, controller } = build(state);
      controller.openGrandContestPanel();
      const button = quick(deps, 0);
      const next = { ...deps.session.getState(), playthroughId: 'contest-run-2' };
      deps.session.commit(next);
      button.click();
      expect(deps.session.getState()).toBe(next);
    });
  });

  describe('playthrough boundary cleanup', () => {
    it('closes Victory Progress and Marketplace panels when playthroughId changes with the same viewer seat', () => {
      const { state } = makeFixture('playthrough-cleanup');
      state.playthroughId = 'campaign-a';
      const marketEl = document.createElement('div');
      marketEl.id = 'marketplace-panel';
      vi.mocked(createMarketplacePanel).mockImplementationOnce(container => {
        container.appendChild(marketEl);
        return marketEl;
      });
      const { deps, controller } = build(state);

      controller.openVictoryProgressPanel();
      controller.openMarketplacePanel();
      expect(deps.uiLayer.querySelector('#victory-progress-panel')).not.toBeNull();
      expect(deps.uiLayer.querySelector('#marketplace-panel')).not.toBeNull();

      deps.session.commit({ ...deps.session.getState(), playthroughId: 'campaign-b' });

      expect(deps.uiLayer.querySelector('#victory-progress-panel')).toBeNull();
      expect(deps.uiLayer.querySelector('#marketplace-panel')).toBeNull();
    });

    it('ignores a stale espionage remote target picker choice after playthroughId changes', () => {
      const { state, aiCivId } = makeFixture('espionage-picker-stale-pt');
      state.playthroughId = 'campaign-a';
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['satellite-surveillance'];
      const spy = {
        id: 'spy-1', owner: 'player', name: 'Agent 1', unitType: 'spy_scout' as const,
        targetCivId: null, targetCityId: null, position: null,
        status: 'idle' as const, experience: 0, currentMission: null,
        cooldownTurns: 0, promotion: undefined, promotionAvailable: false, feedsFalseIntel: false,
      };
      state.espionage = {
        player: { spies: { 'spy-1': spy }, maxSpies: 1, counterIntelligence: {} },
      };
      let capturedChoose: Parameters<typeof panelViews.espionage.targetPicker>[1]['onChoose'] | undefined;
      const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('satellite_surveillance');
      try {
        const { deps, controller } = build(state, {
          panelViews: {
            ...panelViews,
            espionage: {
              ...panelViews.espionage,
              targetPicker: (_layer, opts) => {
                capturedChoose = opts.onChoose;
                return document.createElement('div');
              },
            },
          },
        });
        controller.openEspionagePanel();
        const options = mockedCallArg<{ onStartMission: (spyId: string) => void }>(createEspionagePanel, 0, 1);
        options.onStartMission('spy-1');
        expect(capturedChoose).toBeDefined();

        const next = { ...deps.session.getState(), playthroughId: 'campaign-b' };
        deps.session.commit(next);
        capturedChoose!({ civId: aiCivId, civName: 'Rival', cityId: 'ai-city-1', cityName: 'Rival Capital' });

        expect(deps.session.getState()).toBe(next);
      } finally {
        promptSpy.mockRestore();
      }
    });

    it('closes an open City panel when playthroughId changes with the same viewer seat and city id', () => {
      const { state } = makeFixture('city-panel-playthrough-close');
      state.playthroughId = 'city-pt-1';
      state.cities['test-city'] = makeCity('test-city');
      const view = {
        element: document.createElement('div'),
        update: vi.fn(),
        close: vi.fn(),
      };
      vi.mocked(createCityPanelView).mockReturnValueOnce(view);
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(state.cities['test-city']);
      deps.session.commit({ ...deps.session.getState(), playthroughId: 'city-pt-2' });

      expect(view.close).toHaveBeenCalledTimes(1);
      expect(view.update).not.toHaveBeenCalled();
    });

    it('guards city-panel strategic launch confirmation against duplicate clicks and playthrough changes', () => {
      const { state, aiCivId } = makeFixture('city-panel-strategic-launch-guards');
      state.playthroughId = 'launch-pt-1';
      const targetPos = { q: 1, r: 1 };
      state.cities['silo'] = makeCity('silo', { buildings: ['missile_silo'] });
      state.cities['target'] = makeCity('target', { owner: aiCivId, position: targetPos });
      owned(state.civilizations, aiCivId).cities = ['target'];
      owned(state.civilizations, 'player').strategicArsenal = 2;
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiCivId];
      owned(state.civilizations, 'player').visibility = { tiles: { [hexKey(targetPos)]: 'visible' }, lastSeen: {} };
      const { deps, controller } = build(state);

      controller.openCityPanelForCity(state.cities['silo']);
      const cityPanelOptions = mockedCallArg<{ onPrepareStrategicLaunch: (cityId: string) => void }>(createCityPanelView, 0, 3);

      // 1. Stale confirmation after playthrough change does nothing.
      cityPanelOptions.onPrepareStrategicLaunch('silo');
      const staleFlow = mockedCallArg<{ onConfirmLaunch: (targetCityId: string) => void }>(createStrategicLaunchFlow, 0, 3);
      deps.session.commit({ ...deps.session.getState(), playthroughId: 'launch-pt-2' });
      staleFlow.onConfirmLaunch('target');
      expect(fixtureValue(deps.session.getState().civilizations.player).strategicArsenal).toBe(2);

      // 2. Stale city-panel callback from launch-pt-1 cannot open a new launch flow in launch-pt-2.
      cityPanelOptions.onPrepareStrategicLaunch('silo');
      expect(createStrategicLaunchFlow).toHaveBeenCalledTimes(1);

      // 3. Reopening the city panel in the active playthrough deduplicates duplicate launch confirmations.
      controller.openCityPanelForCity(fixtureValue(deps.session.getState().cities.silo));
      const activeCityPanelOptions = mockedCallArg<{ onPrepareStrategicLaunch: (cityId: string) => void }>(createCityPanelView, 1, 3);
      activeCityPanelOptions.onPrepareStrategicLaunch('silo');
      const activeFlow = mockedCallArg<{ onConfirmLaunch: (targetCityId: string) => void }>(createStrategicLaunchFlow, 1, 3);
      activeFlow.onConfirmLaunch('target');
      activeFlow.onConfirmLaunch('target');
      expect(fixtureValue(deps.session.getState().civilizations.player).strategicArsenal).toBe(1);
    });

    it('ignores stale Marketplace callbacks after close or seat/playthrough change', () => {
      const { state } = makeFixture('marketplace-stale-callbacks');
      state.playthroughId = 'mp-pt-1';
      const { deps, controller } = build(state);

      controller.openMarketplacePanel();
      const firstCallbacks = mockedCallArg<{
        onClose: () => void;
        onSelectUnit: (unitId: string) => void;
        onSetFuelConservation: (policy: 'normal' | 'ration') => void;
      }>(createMarketplacePanel, 0, 2);

      // Reopen supersedes the first session; calling first onClose or action must not touch the second session.
      controller.openMarketplacePanel();
      const secondCallbacks = mockedCallArg<{
        onSetFuelConservation: (policy: 'normal' | 'ration') => void;
      }>(createMarketplacePanel, 1, 2);
      const beforeCommit = deps.session.getState();

      firstCallbacks.onClose();
      firstCallbacks.onSetFuelConservation('ration');
      firstCallbacks.onSelectUnit('u-1');
      expect(deps.session.getState()).toBe(beforeCommit);
      expect(deps.selectionController.selectUnit).not.toHaveBeenCalled();

      // Changing playthrough invalidates the second session's callbacks as well.
      const nextCampaign = { ...beforeCommit, playthroughId: 'mp-pt-2' };
      deps.session.commit(nextCampaign);
      secondCallbacks.onSetFuelConservation('ration');
      expect(deps.session.getState()).toBe(nextCampaign);
    });

    it('ignores stale Pirate Waters callbacks after close or playthrough change', () => {
      const { state } = makeFixture('pirate-waters-stale-callbacks');
      state.playthroughId = 'pw-pt-1';
      addPirateFixture(state, { q: 5, r: 5 }, { q: 5, r: 4 }, 'attacker');
      const { deps, controller } = build(state);

      controller.openPirateWaters();
      const firstCallbacks = mockedCallArg<{
        onClose: () => void;
        onFocus: (target: PirateFocusTarget) => void;
        onPayTribute: (factionId: string) => unknown;
      }>(createPirateWatersPanel, 0, 2);

      firstCallbacks.onClose();
      firstCallbacks.onFocus({ kind: 'region', center: { q: 5, r: 5 }, radius: 1, label: 'x' });
      expect(firstCallbacks.onPayTribute('pirate-1')).toBeUndefined();
      expect(deps.focusPirateTarget).not.toHaveBeenCalled();
      expect(deps.applyPirateActionResult).not.toHaveBeenCalled();

      // Reopen and switch playthrough; callbacks captured before switch must be rejected.
      controller.openPirateWaters();
      const secondCallbacks = mockedCallArg<{
        onFocus: (target: PirateFocusTarget) => void;
        onPayTribute: (factionId: string) => unknown;
      }>(createPirateWatersPanel, 1, 2);
      deps.session.commit({ ...deps.session.getState(), playthroughId: 'pw-pt-2' });
      secondCallbacks.onFocus({ kind: 'region', center: { q: 5, r: 5 }, radius: 1, label: 'x' });
      expect(secondCallbacks.onPayTribute('pirate-1')).toBeUndefined();
      expect(deps.focusPirateTarget).not.toHaveBeenCalled();
      expect(deps.applyPirateActionResult).not.toHaveBeenCalled();
    });

    it('ignores stale Notification Log, Council, and Tech callbacks after close or campaign switch', () => {
      const { state } = makeFixture('knowledge-stale-callbacks');
      state.playthroughId = 'kn-pt-1';
      const fakeLog = document.createElement('div');
      vi.mocked(createNotificationLogPanel).mockReturnValueOnce(fakeLog);
      const { deps, controller } = build(state);

      // 1. Notification Log: stale callbacks after playthrough switch are ignored.
      controller.openNotificationLog();
      const logCallbacks = mockedCallArg<{
        onFocusTarget: (target: NotificationMapTarget) => void;
        onMarkRead: (id: string) => void;
      }>(createNotificationLogPanel, 0, 1);
      const pt2 = { ...deps.session.getState(), playthroughId: 'kn-pt-2' };
      deps.session.commit(pt2);
      logCallbacks.onFocusTarget({ kind: 'map', coord: { q: 1, r: 1 }, label: 'Target' });
      logCallbacks.onMarkRead('notif-1');
      expect(deps.focusNotificationTarget).not.toHaveBeenCalled();
      expect(deps.session.getState()).toBe(pt2);

      // 2. Council: stale callbacks after close or campaign switch do not mutate settings or dispatch actions.
      controller.openCouncilPanel();
      const councilCallbacks = mockedCallArg<{
        onClose: () => void;
        onTalkLevelChange: (level: CouncilTalkLevel) => void;
        onCardAction: (cardId: string, action?: unknown) => void;
      }>(createCouncilPanel, 0, 2);
      councilCallbacks.onClose();
      councilCallbacks.onTalkLevelChange('quiet');
      councilCallbacks.onCardAction('constraint-science', { kind: 'open-tech' });
      expect(saveSettings).not.toHaveBeenCalled();
      expect(createTechPanel).not.toHaveBeenCalled();

      // 3. Tech: stale callbacks after close or campaign switch return undefined and do not mutate queue.
      controller.openTechPanel();
      const techCallbacks = mockedCallArg<{
        onClose: () => void;
        onQueueResearch: (techId: string) => GameState | undefined;
      }>(createTechPanel, 0, 2);
      const pt3 = { ...deps.session.getState(), playthroughId: 'kn-pt-3' };
      deps.session.commit(pt3);
      expect(techCallbacks.onQueueResearch('writing')).toBeUndefined();
      expect(deps.session.getState()).toBe(pt3);
    });

    it('ignores stale Espionage panel callbacks after close, campaign switch, or prompt-time switch', () => {
      const { state } = makeFixture('espionage-stale-callbacks');
      state.playthroughId = 'esp-pt-1';
      state.cities['home'] = makeCity('home');
      owned(state.civilizations, 'player').cities.push('home');
      placeSpy(state, 'spy-1', { status: 'stationed' });
      const { deps, controller } = build(state);

      // 1. Callbacks after onClose are ignored.
      controller.openEspionagePanel();
      const firstCallbacks = mockedCallArg<{
        onClose: () => void;
        onRecall: (spyId: string) => void;
        onShowCaptureChoice: (spyId: string, owner: string) => void;
      }>(createEspionagePanel, 0, 1);
      const before = deps.session.getState();
      firstCallbacks.onClose();
      firstCallbacks.onRecall('spy-1');
      firstCallbacks.onShowCaptureChoice('spy-1', 'ai-1');
      expect(deps.session.getState()).toBe(before);
      expect(deps.showEspionageCaptureChoice).not.toHaveBeenCalled();

      // 2. Campaign switch during window.prompt in onAssignDefensive aborts embedding.
      controller.openEspionagePanel();
      const secondCallbacks = mockedCallArg<{
        onAssignDefensive: (spyId: string) => void;
      }>(createEspionagePanel, 1, 1);
      const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => {
        deps.session.commit({ ...deps.session.getState(), playthroughId: 'esp-pt-2' });
        return 'home';
      });
      try {
        secondCallbacks.onAssignDefensive('spy-1');
        expect(deps.session.getState().playthroughId).toBe('esp-pt-2');
        expect(deps.session.getState().espionage?.player?.spies['spy-1']?.status).toBe('stationed');
      } finally {
        promptSpy.mockRestore();
      }
    });

    it('ignores stale wonder, city-overview, and city-panel callbacks after replacement or playthrough change', () => {
      const { state } = makeFixture('city-panel-stale-callbacks');
      state.playthroughId = 'city-cb-1';
      state.cities['city-a'] = makeCity('city-a');
      state.cities['city-b'] = makeCity('city-b');
      owned(state.civilizations, 'player').cities = ['city-a', 'city-b'];
      const { deps, controller } = build(state);

      // Wonder panel: reopening invalidates prior panel's callbacks.
      controller.openWonderPanelForCityId('city-a');
      const staleWonder = mockedCallArg<{ onStartBuild: (cityId: string, wonderId: string) => void; onClose: () => void }>(createWonderPanel, 0, 3);
      controller.openWonderPanelForCityId('city-b');
      vi.mocked(deps.getElementById).mockClear();
      staleWonder.onClose();
      staleWonder.onStartBuild('city-a', 'oracle-of-delphi');
      expect(deps.getElementById).not.toHaveBeenCalledWith('wonder-panel');
      expect(fixtureValue(deps.session.getState().cities['city-a']).productionQueue).toHaveLength(0);

      // City overview panel: playthrough change invalidates prior callbacks.
      controller.openCityOverviewPanel();
      const staleOverview = mockedCallArg<{ onOpenCity: (cityId: string) => void; onAppeaseFaction: (cityId: string) => void }>(
        createCityOverviewPanel,
        0,
        2,
      );
      deps.session.commit({ ...deps.session.getState(), playthroughId: 'city-cb-2' });
      staleOverview.onOpenCity('city-a');
      staleOverview.onAppeaseFaction('city-a');
      expect(createCityPanelView).not.toHaveBeenCalled();
      expect(deps.diplomacyActions.handleAppeaseFaction).not.toHaveBeenCalled();

      // City panel: reopening for city-b invalidates city-a's build and close callbacks.
      const viewA = { element: document.createElement('div'), update: vi.fn(), close: vi.fn() };
      const viewB = { element: document.createElement('div'), update: vi.fn(), close: vi.fn() };
      vi.mocked(createCityPanelView).mockReturnValueOnce(viewA).mockReturnValueOnce(viewB);
      controller.openCityPanelForCity(fixtureValue(deps.session.getState().cities['city-a']));
      const staleCityOpts = mockedCallArg<{ onBuild: (cityId: string, itemId: string) => unknown; onClose: () => void }>(
        createCityPanelView,
        0,
        3,
      );
      controller.openCityPanelForCity(fixtureValue(deps.session.getState().cities['city-b']));
      expect(viewA.close).toHaveBeenCalledTimes(1);

      staleCityOpts.onClose();
      staleCityOpts.onBuild('city-a', 'warrior');
      expect(viewB.close).not.toHaveBeenCalled();
      expect(fixtureValue(deps.session.getState().cities['city-a']).productionQueue).toHaveLength(0);
    });
  });
});
