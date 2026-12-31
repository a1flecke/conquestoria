import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from './fixture-value';
import { vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { getAvailableTechs } from '@/domain/research/tech.queries';
import type { GameState } from '@/core/types';
import { createGameSession } from '@/application/game-session';
import { createSelectionStore } from '@/application/selection-store';
import { showVictoryPanel } from '@/adapters/ui/victory-panel';
import type { VictoryPanelOptions } from '@/application/panel-views-port';
import { RoundPresentationGate } from '@/application/presentation/round-presentation-gate';
import { panelViews } from '@/adapters/ui/panel-views';
import type { TurnFlowControllerDeps, TurnFlowRenderer, TurnFlowAudio } from '@/application/controllers/turn-flow-controller';
import { createModuleBackedSaveRepository } from './module-backed-save-repository';
import { owned } from './owned-state';

/**
 * Shared fixtures for the turn-flow controller tests: a small solo game with its required choices cleared (so
 * `endTurn` is not stopped by the research/production prompts), and a full set of controller deps with fakes.
 */
/**
 * `endTurn` blocks (returns early with a toast) whenever the current
 * player has a pending research or production choice -- `createNewGame`
 * starts with both unset, so every endTurn-driving test needs a fixture
 * that has already cleared them, or every test would hit that early exit
 * instead of the behavior under test.
 */
export function clearRequiredChoices(state: GameState, civId: string): void {
  const civ = owned(state.civilizations, civId);
  owned(civ, 'techState').currentResearch = getAvailableTechs(civ.techState)[0]?.id ?? null;
  for (const city of Object.values(state.cities)) {
    if (city.owner === civId && city.productionQueue.length === 0) {
      owned(state.cities, city.id).productionQueue = ['warrior'];
    }
  }
}

export function makeFixture(): WorkingState {
  const state = createNewGame(undefined, 'turn-flow-controller', 'small');
  state.currentPlayer = 'player';
  state.units = {};
  Object.keys(state.civilizations).forEach((civId, index) => {
    const civilization = owned(state.civilizations, civId);
    civilization.units = [];
    const city = foundCity(civId, { q: index, r: 1 }, state.map, idCounters);
    city.id = `${civId}-survival-city`;
    state.cities[city.id] = city;
    civilization.cities = [city.id];
  });
  clearRequiredChoices(state, 'player');
  return state;
}

export const idCounters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };

export function fakeRenderer(overrides: Partial<TurnFlowRenderer> = {}): TurnFlowRenderer {
  return {
    setRenderView: vi.fn(),
    enterCurtain: vi.fn(),
    getCurtainView: vi.fn(() => null),
    clearHighlights: vi.fn(),
    setJourneyPath: vi.fn(),
    setKeyboardCursor: vi.fn(),
    setSelectedUnitId: vi.fn(),
    animateUnitMove: vi.fn((_unit, _path, done) => done()),
    setSelectedPirateFactionId: vi.fn(),
    setStrategicLaunchPreview: vi.fn(),
    camera: { centerOn: vi.fn() },
    ...overrides,
  };
}

function fakeAudio(overrides: Partial<TurnFlowAudio> = {}): TurnFlowAudio {
  return {
    playCue: vi.fn(),
    setMasterVolume: vi.fn(),
    stopPirateAmbience: vi.fn(),
    stopNaturalWonderAmbient: vi.fn(),
    ...overrides,
  };
}

export function baseDeps(state: GameState, overrides: Partial<TurnFlowControllerDeps> = {}): TurnFlowControllerDeps {
  const handle = createGameSession(state);
  const session = overrides.session ?? handle;
  const elements = new Map<string, HTMLElement>();
  const uiLayer = overrides.uiLayer ?? document.createElement('div');
  const setBlockingOverlay = overrides.setBlockingOverlay ?? vi.fn();
  return {
    session,
    saves: createModuleBackedSaveRepository(),
    unpublished: handle.unpublished,
    selection: createSelectionStore(),
    renderLoop: fakeRenderer(),
    bus: new EventBus(),
    uiLayer,
    panelViews,
    audio: fakeAudio(),
    router: { close: vi.fn(), open: vi.fn(), closeGroup: vi.fn() },
    roundPresentationGate: new RoundPresentationGate(),
    ceremonies: {
      clearForHandoff: vi.fn(),
      // #993: mirrors the real coordinator's default victory presentation
      // (block + render) closely enough for tests that only care about the
      // panel appearing, without requiring a real PanelHost/coordinator in
      // every one of them. Tests exercising the coordinator's own
      // overlay-depth/backlog behavior construct a real one explicitly (see
      // the hot-seat handoff describe block below).
      enqueueVictory: vi.fn((options: VictoryPanelOptions) => {
        setBlockingOverlay('victory');
        showVictoryPanel(uiLayer, options);
      }),
    },
    notifier: { withHappenedTurn: (_turn, fn) => fn(), clearForHandoff: vi.fn() },
    clearHudForHandoff: vi.fn(),
    closeOutlinerForHandoff: vi.fn(),
    userSettingsStore: { getMasterVolume: () => 0.8 },
    getElementById: id => elements.get(id) ?? null,
    getNetworkIntentPanel: () => null,
    closeVictoryProgressPanel: vi.fn(),
    refreshVictoryProgressPanel: vi.fn(),
    showNotification: vi.fn(),
    updateHUD: vi.fn(),
    setBlockingOverlay,
    currentCiv: () => fixtureValue(session.getState().civilizations[session.getState().currentPlayer]),
    getUnitTurnFlow: () => ({ showEndTurnUnitWarningIfNeeded: () => false }),
    deselectUnit: vi.fn(),
    selectNextUnit: vi.fn(),
    scheduleSelectNextUnit: vi.fn(),
    scanBeastSightings: vi.fn(),
    scanSubmarineSightings: vi.fn(),
    maybeShowPendingHoardChoice: vi.fn(),
    maybeShowPendingGeneralChoice: vi.fn(),
    maybeShowHomelandChoice: vi.fn(),
    checkAdvisors: vi.fn(),
    showGameModeSelection: vi.fn(),
    reloadPage: vi.fn(),
    openCityPanelForCity: vi.fn(),
    ...overrides,
  };
}
