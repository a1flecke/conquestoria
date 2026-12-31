import type { WorkingState } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
//
// Isolated from selection-controller.test.ts because this file mocks
// `@/adapters/ui/selected-unit-info` module-wide (vi.mock hoists to the top of the
// file) to capture the ~30 callbacks `selectUnit` wires into it -- doing
// that in the same file as tests asserting real DOM rendering would break
// those tests.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { draftOf } from '@/kernel/immutability';
import { createUnit } from '@/domain/units/unit-creation.commands';
import type { GameState, Unit } from '@/core/types';
import { createGameSession } from '@/application/game-session';
import { createSelectionStore } from '@/application/selection-store';
import { createPanelHost } from '@/application/panel-host';
import type { CeremonyCoordinator } from '@/application/controllers/ceremony-coordinator';
import type { UnitTurnFlow } from '@/application/controllers/unit-turn-flow';
import {
  createSelectionController,
  type SelectionControllerDeps,
  type SelectionControllerRenderer,
} from '@/application/controllers/selection-controller';
import * as workerActions from '@/domain/units/outpost.commands';
import * as saveManager from '@/adapters/storage/save-manager';
import * as selectedUnitInfo from '@/adapters/ui/selected-unit-info';
import { createModuleBackedSaveRepository } from '../../helpers/module-backed-save-repository';
import { panelViews } from '@/adapters/ui/panel-views';

vi.mock('@/adapters/ui/selected-unit-info', () => ({
  renderSelectedUnitInfo: vi.fn(),
}));
vi.mock('@/adapters/storage/save-manager', async () => {
  const actual = await vi.importActual<typeof saveManager>('@/adapters/storage/save-manager');
  return { ...actual, autoSave: vi.fn().mockResolvedValue(undefined) };
});

function makeFixture(): WorkingState {
  const state = createNewGame(undefined, 'selection-controller-outpost', 'small');
  state.currentPlayer = 'player';
  state.units = {};
  for (const civId of Object.keys(state.civilizations)) {
    owned(state.civilizations, civId).units = [];
  }
  return state;
}

const idCounters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };

function placePlayerUnit(state: WorkingState, id: string, overrides: Partial<Unit> = {}): Unit {
  const template = createUnit('warrior', 'player', { q: 0, r: 0 }, idCounters);
  state.units[id] = { ...template, id, owner: 'player', position: { q: 0, r: 0 }, ...overrides };
  if (!owned(state.civilizations, 'player').units.includes(id)) owned(state.civilizations, 'player').units.push(id);
  return state.units[id];
}

function fakeRenderer(): SelectionControllerRenderer {
  return {
    hasMovingUnit: () => false,
    setSelectedUnitId: vi.fn(),
    setHighlights: vi.fn(),
    clearHighlights: vi.fn(),
    setJourneyPath: vi.fn(),
    setRenderView: vi.fn(),
    animateUnitMove: vi.fn(),
    animateUnitSlide: vi.fn(),
    animateUnitAppear: vi.fn(),
    setStrategicLaunchPreview: vi.fn(),
    frameMovement: vi.fn(),
    camera: { centerOn: vi.fn() },
  };
}

function fakeCeremonies(): CeremonyCoordinator {
  return {
    enqueueWonderDiscovery: vi.fn(),
    enqueueLegendaryCompletion: vi.fn(),
    enqueueEventChainConclusion: vi.fn(),
    enqueueWorldRaceConclusion: vi.fn(),
    enqueueGeneralRetirement: vi.fn(),
    enqueueGrandContestMedal: vi.fn(),
    enqueueVictory: vi.fn(),
    beginDeferredAction: vi.fn(),
    endAction: vi.fn(),
    clearForHandoff: vi.fn(),
    clearForNewGame: vi.fn(),
  };
}

function fakeUnitTurnFlow(): UnitTurnFlow {
  return {
    skipUnitAction: vi.fn(),
    showDeleteUnitConfirmation: vi.fn(),
    showEndTurnUnitWarningIfNeeded: () => false,
  };
}

function baseDeps(state: GameState, overrides: Partial<SelectionControllerDeps> = {}): SelectionControllerDeps {
  const session = overrides.session ?? createGameSession(state);
  return {
    focusMap: vi.fn(),
    session,
    audio: { playCue: vi.fn() },
    saves: createModuleBackedSaveRepository(),
    selection: createSelectionStore(),
    renderLoop: fakeRenderer(),
    bus: new EventBus(),
    uiLayer: document.createElement('div'),
    panelViews,
    host: createPanelHost(document.createElement('div')),
    ceremonies: fakeCeremonies(),
    getInfoPanel: () => document.getElementById('info-panel'),
    showNotification: vi.fn(),
    updateHUD: vi.fn(),
    clearUnloadState: vi.fn(),
    getUnitTurnFlow: () => fakeUnitTurnFlow(),
    foundCityAction: vi.fn(),
    performWorkerAction: vi.fn(),
    performPreach: vi.fn(),
    restAction: vi.fn(),
    openNetworkIntentPanel: vi.fn(),
    openUnitStackPicker: vi.fn(),
    openPirateHeadquartersAssault: vi.fn(),
    handleEstablishRoute: vi.fn(),
    executeUpgrade: vi.fn(() => false),
    ensurePlayerWarState: vi.fn(),
    scanBeastSightings: vi.fn(),
    scanSubmarineSightings: vi.fn(),
    currentCiv: () => fixtureValue(session.getState().civilizations[session.getState().currentPlayer]),
    advisorSystem: { resetMessage: vi.fn(), check: vi.fn() },
    ...overrides,
  };
}

describe('SelectionController onEstablishOutpost (regression)', () => {
  beforeEach(() => {
    vi.mocked(selectedUnitInfo.renderSelectedUnitInfo).mockClear();
    vi.mocked(saveManager.autoSave).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('persists the game via autoSave after a successful outpost establishment', () => {
    // Regression: the 8c extraction (#787) accidentally dropped this
    // autoSave call while moving selectUnit out of main.ts -- caught by a
    // line-by-line diff against the pre-extraction source, not by a test,
    // which is exactly why this test exists now.
    const state = makeFixture();
    placePlayerUnit(state, 'u1', { type: 'expedition' });
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('bronze-working');
    owned(state, 'map').tiles['0,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['0,0'])),
      owner: null, resource: 'iron', improvement: 'none', improvementTurnsLeft: 0,
    };
    document.body.innerHTML = '<div id="info-panel"></div>';

    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    controller.selectUnit('u1');

    const options = vi.mocked(selectedUnitInfo.renderSelectedUnitInfo).mock.calls[0]![3] as {
      onEstablishOutpost: (unitId: string) => void;
    };
    options.onEstablishOutpost('u1');

    const founded = deps.session.getState();
    expect(founded.units.u1).toBeUndefined();
    expect(founded.map.tiles['0,0']).toMatchObject({ owner: 'player', improvement: 'resource_outpost' });
    expect(saveManager.autoSave).toHaveBeenCalledWith(founded, founded);
  });

  it('does not establish or save when the unit cannot establish an outpost', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    document.body.innerHTML = '<div id="info-panel"></div>';

    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    controller.selectUnit('u1');

    const options = vi.mocked(selectedUnitInfo.renderSelectedUnitInfo).mock.calls[0]![3] as {
      onEstablishOutpost: (unitId: string) => void;
    };
    options.onEstablishOutpost('u1');

    expect(deps.session.getState()).toBe(state);
    expect(saveManager.autoSave).not.toHaveBeenCalled();
    expect(deps.showNotification).toHaveBeenCalledWith('A deployed Expedition is required to establish an outpost.', 'warning');
  });

  it.each([null, 'iron'] as const)('keeps hidden resources out of site refusals (%s)', resource => {
    const state = makeFixture();
    const unit = placePlayerUnit(state, 'u1', { type: 'expedition' });
    owned(state, 'map').tiles['0,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['0,0'])),
      owner: 'ai-1', resource, improvement: 'none', improvementTurnsLeft: 0,
    };
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    controller.selectUnit(unit.id);
    const options = fixtureValue(vi.mocked(selectedUnitInfo.renderSelectedUnitInfo).mock.calls[0])[3];

    fixtureValue(options?.onEstablishOutpost)(unit.id);

    expect(deps.showNotification).toHaveBeenCalledWith('An outpost cannot be established here.', 'warning');
    expect(deps.session.getState()).toBe(state);
    expect(saveManager.autoSave).not.toHaveBeenCalled();
  });

  it('rejects a stale callback after ownership changes even on an eligible tile', () => {
    const state = makeFixture();
    const unit = placePlayerUnit(state, 'u1', { type: 'expedition' });
    document.body.innerHTML = '<div id="info-panel"></div>';
    const perform = vi.spyOn(workerActions, 'performEstablishOutpost');
    const session = createGameSession(state);
    const controller = createSelectionController(baseDeps(state, { session }));
    controller.selectUnit(unit.id);
    const options = fixtureValue(vi.mocked(selectedUnitInfo.renderSelectedUnitInfo).mock.calls[0])[3];
    session.commit({ ...state, units: { ...state.units, [unit.id]: { ...unit, owner: 'other' } } });
    fixtureValue(options?.onEstablishOutpost)(unit.id);
    expect(perform).not.toHaveBeenCalled();
    expect(saveManager.autoSave).not.toHaveBeenCalled();
  });
});
