import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { editSessionState } from '../../helpers/edit-session-state';
import { describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { createEspionageCivState } from '@/systems/espionage-system';
import { AIR_MISSION_FAILURE_MESSAGES } from '@/systems/air-operations-system';
import type { GameState, Unit } from '@/core/types';
import { createGameSession } from '@/application/game-session';
import { createSelectionStore } from '@/application/selection-store';
import { createPanelHost } from '@/application/panel-host';
import type { CeremonyCoordinator } from '@/application/controllers/ceremony-coordinator';
import type { UnitTurnFlow } from '@/application/controllers/unit-turn-flow';
import type { ExecuteUnitMoveResult } from '@/domain/units/movement.commands';
import { buildSelectedUnitHighlights } from '@/application/map-intents/selected-unit-highlights';
import { hexKey } from '@/kernel/hex-utils';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { completeUnitProduction } from '@/systems/unit-production-completion';
import { assertNoIllegalBlockingOccupancy } from '../../helpers/save-state-invariants';
import {
  createSelectionController,
  type SelectionControllerDeps,
  type SelectionControllerRenderer,
} from '@/application/controllers/selection-controller';
import { subscribeRecordingViews } from '../../helpers/session-subscribers';
import { createModuleBackedSaveRepository } from '../../helpers/module-backed-save-repository';
import { panelViews } from '@/adapters/ui/panel-views';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

function makeFixture(): WorkingState {
  const state = createNewGame(undefined, 'selection-controller', 'small');
  state.currentPlayer = 'player';
  // Strip the settler/warrior createNewGame seeds by default so fixtures that
  // place their own units get a deterministic, fully-controlled unit roster
  // (relevant for selectNextUnit's "skip current"/"none left" tests below).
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

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent === text);
  if (!button) throw new Error(`No button with exact text "${text}" found in container`);
  return button as HTMLButtonElement;
}

const SPY_POST = { q: 1, r: 0 };

function tryUntilInfiltrate(
  unitType: Unit['type'],
  predicate: (state: GameState, uid: string) => boolean,
  setup?: (deps: SelectionControllerDeps) => void,
): { deps: SelectionControllerDeps; uid: string } | null {
  for (let i = 0; i < 200; i++) {
    const uid = `infiltrator-${i}`;
    const state = makeFixture();
    const template = Object.values(state.cities)[0]!;
    // Spies infiltrate from the tile next to the city; they never stand on it.
    state.cities['enemy-city'] = { ...template, id: 'enemy-city', owner: 'ai-1', position: { q: 0, r: 0 } };
    placePlayerUnit(state, uid, { type: unitType, position: SPY_POST });
    state.espionage = { player: createEspionageCivState() };
    owned(state.espionage, 'player').spies[uid] = {
      id: uid, owner: 'player', name: 'Agent', unitType,
      targetCivId: null, targetCityId: null, position: null,
      status: 'idle', experience: 0, currentMission: null,
      cooldownTurns: 0, promotion: undefined, promotionAvailable: false, feedsFalseIntel: false,
    };
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    setup?.(deps);

    controller.selectUnit(uid);
    const panel = document.getElementById('info-panel')!;
    findButtonByText(panel, 'Infiltrate City').click();

    if (predicate(deps.session.getState(), uid)) {
      return { deps, uid };
    }
  }
  return null;
}

function fakeRenderer(overrides: Partial<SelectionControllerRenderer> = {}): SelectionControllerRenderer {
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
    ...overrides,
  };
}

function fakeCeremonies(overrides: Partial<CeremonyCoordinator> = {}): CeremonyCoordinator {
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
    ...overrides,
  };
}

function fakeUnitTurnFlow(overrides: Partial<UnitTurnFlow> = {}): UnitTurnFlow {
  return {
    skipUnitAction: vi.fn(),
    showDeleteUnitConfirmation: vi.fn(),
    showEndTurnUnitWarningIfNeeded: () => false,
    ...overrides,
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
    // A real EventBus, not a `{ emit: vi.fn() }` stand-in -- deps.bus is
    // typed as the concrete class (see selection-controller.ts's docblock on
    // that field) since two downstream calls require it, not just `.emit`.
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

describe('SelectionController', () => {
  it('a state write publishes through the session subscription, not a controller push (#1199)', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const views = subscribeRecordingViews(deps.session);
    const controller = createSelectionController(deps);
    controller.selectUnit('u1');
    const before = views.renderer.setGameState.mock.calls.length;

    deps.session.commit({ ...deps.session.getState(), turn: deps.session.getState().turn + 1 });

    expect(views.renderer.setGameState.mock.calls.length).toBe(before + 1);
    expect(views.renderer.setGameState.mock.calls.at(-1)![0]).toBe(deps.session.getState());
    expect(views.hud.update).toHaveBeenCalled();
  });

  it('selecting a unit sets movement and attack ranges from its highlights', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);

    controller.selectUnit('u1');

    expect(deps.selection.getSelectedUnitId()).toBe('u1');
    expect(deps.selection.getMovementRange().length).toBeGreaterThan(0);
    expect(deps.renderLoop.setSelectedUnitId).toHaveBeenCalledWith('u1');
    expect(deps.renderLoop.setHighlights).toHaveBeenCalled();
  });

  it('selecting a unit threads buildSelectedUnitHighlights\' water recovery into the store', () => {
    // Replaces a pre-8c grep assertion (`tests/main.integration.test.ts`
    // "land-unit water recovery wiring") that checked this wiring by matching
    // `waterRecovery: highlightResult.waterRecovery` as text inside
    // `main.ts`'s `selectUnit` -- that function now lives here instead.
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    const expected = buildSelectedUnitHighlights(state, 'u1').waterRecovery;

    controller.selectUnit('u1');

    expect(deps.selection.getWaterRecovery()).toEqual(expected);
  });

  it('selecting a unit renders the info panel via the real DOM node', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);

    controller.selectUnit('u1');

    const panel = document.getElementById('info-panel')!;
    expect(panel.children.length).toBeGreaterThan(0);
  });

  it('does not select a unit that is mid-animation, and warns instead', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state, { renderLoop: fakeRenderer({ hasMovingUnit: () => true }) });
    const controller = createSelectionController(deps);

    controller.selectUnit('u1');

    expect(deps.selection.getSelectedUnitId()).toBeNull();
    expect(deps.showNotification).toHaveBeenCalledWith('Unit is moving.', 'info');
  });

  it('refuses to select a unit not owned by the current player (hot-seat safety)', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'enemy-unit', { owner: 'ai-1' });
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);

    controller.selectUnit('enemy-unit');

    expect(deps.selection.getSelectedUnitId()).toBeNull();
  });

  it('deselecting clears the store, highlights, journey path, and hides the info panel', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    controller.selectUnit('u1');

    controller.deselectUnit();

    expect(deps.selection.getSelectedUnitId()).toBeNull();
    expect(deps.selection.getMovementRange()).toEqual([]);
    expect(deps.selection.getAttackRange()).toEqual([]);
    expect(deps.renderLoop.setSelectedUnitId).toHaveBeenCalledWith(null);
    expect(deps.renderLoop.clearHighlights).toHaveBeenCalled();
    expect(deps.renderLoop.setJourneyPath).toHaveBeenCalledWith(null);
    const panel = document.getElementById('info-panel')!;
    expect(panel.style.display).toBe('none');
    expect(panel.children.length).toBe(0);
  });

  it('selectNextUnit skips the currently selected unit when another is available', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    placePlayerUnit(state, 'u2');
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    controller.selectUnit('u1');

    controller.selectNextUnit();

    expect(deps.selection.getSelectedUnitId()).toBe('u2');
  });

  it('selectNextUnit silently deselects when no unmoved units remain', () => {
    const state = makeFixture();
    const unit = placePlayerUnit(state, 'u1', { hasMoved: true, movementPointsLeft: 0 });
    void unit;
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);

    controller.selectNextUnit();

    expect(deps.selection.getSelectedUnitId()).toBeNull();
    expect(deps.showNotification).not.toHaveBeenCalled();
  });

  it('isUnitAnimationLocked reflects renderLoop.hasMovingUnit for a non-null id', () => {
    const state = makeFixture();
    const deps = baseDeps(state, { renderLoop: fakeRenderer({ hasMovingUnit: id => id === 'moving-unit' }) });
    const controller = createSelectionController(deps);

    expect(controller.isUnitAnimationLocked('moving-unit')).toBe(true);
    expect(controller.isUnitAnimationLocked('idle-unit')).toBe(false);
    expect(controller.isUnitAnimationLocked(null)).toBe(false);
  });

  it('executeAnimatedUnitMove brackets the ceremony defer window around a successful move', () => {
    // A successful move schedules a real setTimeout (settleFocusAfterMove,
    // #1039) that would otherwise outlive this test -- fake timers make it
    // deterministic and flush it before teardown, matching the pattern
    // already used below for the #1039 tests themselves.
    vi.useFakeTimers();
    try {
      const state = makeFixture();
      placePlayerUnit(state, 'u1');
      document.body.innerHTML = '<div id="info-panel"></div>';
      const ceremonies = fakeCeremonies();
      const deps = baseDeps(state, { ceremonies });
      const controller = createSelectionController(deps);
      const moveResult: ExecuteUnitMoveResult = {
        ok: true,
        path: [{ q: 0, r: 0 }, { q: 1, r: 0 }],
        state: deps.session.getState(),
        events: [],
        revealedTiles: [{ q: 2, r: 0 }],
      } as unknown as ExecuteUnitMoveResult;

      const callOrder: string[] = [];
      (ceremonies.beginDeferredAction as ReturnType<typeof vi.fn>).mockImplementation(() => callOrder.push('begin'));
      (deps.renderLoop.animateUnitMove as ReturnType<typeof vi.fn>).mockImplementation(() => callOrder.push('animate'));

      const result = controller.executeAnimatedUnitMove('u1', () => moveResult);

      expect(result).toBe(moveResult);
      expect(ceremonies.beginDeferredAction).toHaveBeenCalledTimes(1);
      expect(deps.renderLoop.animateUnitMove).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'u1' }), moveResult.path, expect.any(Function), moveResult.revealedTiles,
      );
      expect(callOrder).toEqual(['begin', 'animate']);
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('executeAnimatedUnitMove still ends the ceremony defer window when the move fails, and does not animate', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    document.body.innerHTML = '<div id="info-panel"></div>';
    const ceremonies = fakeCeremonies();
    const deps = baseDeps(state, { ceremonies });
    const controller = createSelectionController(deps);
    // A realistic resolver rejection: omniscient copy aimed at a tile the owner has never explored.
    const moveResult = {
      ok: false, reason: 'occupied', message: 'An enemy unit is blocking the way.',
      from: { q: 0, r: 0 }, to: { q: 999, r: 999 }, path: [], revealedTiles: [], discoveredWonders: [],
    } as unknown as ExecuteUnitMoveResult;

    const result = controller.executeAnimatedUnitMove('u1', () => moveResult);

    expect(result).toBe(moveResult);
    expect(ceremonies.beginDeferredAction).toHaveBeenCalledTimes(1);
    expect(ceremonies.endAction).toHaveBeenCalledTimes(1);
    expect(deps.renderLoop.animateUnitMove).not.toHaveBeenCalled();
    // #1002: the raw resolver message is never echoed; the refusal is explained from the owner's
    // knowledge only (here: the destination is unexplored).
    expect(deps.showNotification).toHaveBeenCalledWith('Too far away to spot.', 'warning');
    expect(deps.showNotification).not.toHaveBeenCalledWith('An enemy unit is blocking the way.', expect.anything());
  });

  it('refreshSelectedUnitAfterCombat deselects when the selected unit died', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    controller.selectUnit('u1');
    editSessionState(deps.session, draft => { delete draft.units.u1; });

    controller.refreshSelectedUnitAfterCombat();

    expect(deps.selection.getSelectedUnitId()).toBeNull();
  });

  it('refreshSelectedUnitAfterCombat deselects when the selected unit was captured (owner changed)', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    controller.selectUnit('u1');
    editSessionState(deps.session, draft => { draft.units.u1 = { ...fixtureValue(draft.units.u1), owner: 'ai-1' }; });

    controller.refreshSelectedUnitAfterCombat();

    expect(deps.selection.getSelectedUnitId()).toBeNull();
  });

  it('refreshSelectedUnitAfterCombat re-selects the surviving unit without playing selection SFX', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1');
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    controller.selectUnit('u1');
    (deps.renderLoop.setSelectedUnitId as ReturnType<typeof vi.fn>).mockClear();

    controller.refreshSelectedUnitAfterCombat();

    expect(deps.selection.getSelectedUnitId()).toBe('u1');
    expect(deps.renderLoop.setSelectedUnitId).toHaveBeenCalledWith('u1');
  });

  // #1039 — after a move settles, focus advances to the next actionable own
  // unit. This is driven by a timer in executeAnimatedUnitMove, NOT the
  // movement-animation completion callback (which the render loop can drop for
  // a move into an unexplored tile, so focus used to stay stranded on the
  // 0-move unit). The `droppedCallbackRenderer` here NEVER invokes onComplete,
  // proving the timer path alone is sufficient.
  function droppedCallbackRenderer(): SelectionControllerRenderer {
    return fakeRenderer({ animateUnitMove: vi.fn() });
  }

  function moveExhausting(deps: SelectionControllerDeps, unitId: string, mpLeft: number): ExecuteUnitMoveResult {
    const current = deps.session.getState();
    // A new, committed state, as the real move callbacks produce: the published one is frozen (#1996).
    const s = {
      ...current,
      units: { ...current.units, [unitId]: { ...current.units[unitId]!, position: { q: 1, r: 0 }, movementPointsLeft: mpLeft, hasMoved: true } },
    };
    deps.session.commit(s);
    return { ok: true, path: [{ q: 0, r: 0 }, { q: 1, r: 0 }], state: s, events: [] } as unknown as ExecuteUnitMoveResult;
  }

  it('#1039: a move that exhausts the unit advances focus even if the animation callback never fires', () => {
    vi.useFakeTimers();
    try {
      const state = makeFixture();
      placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 }, movementPointsLeft: 1 });
      placePlayerUnit(state, 'u2', { position: { q: 5, r: 0 }, movementPointsLeft: 2 });
      document.body.innerHTML = '<div id="info-panel"></div>';
      const deps = baseDeps(state, { renderLoop: droppedCallbackRenderer() });
      const controller = createSelectionController(deps);
      controller.selectUnit('u1');

      controller.executeAnimatedUnitMove('u1', () => moveExhausting(deps, 'u1', 0));
      expect(deps.selection.getSelectedUnitId()).toBe('u1'); // not yet — deferred so the slide plays
      vi.runAllTimers();

      expect(deps.selection.getSelectedUnitId()).toBe('u2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('#1039: a move that leaves movement keeps focus on the moved unit', () => {
    vi.useFakeTimers();
    try {
      const state = makeFixture();
      placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 }, movementPointsLeft: 3 });
      placePlayerUnit(state, 'u2', { position: { q: 5, r: 0 }, movementPointsLeft: 2 });
      document.body.innerHTML = '<div id="info-panel"></div>';
      const deps = baseDeps(state, { renderLoop: droppedCallbackRenderer() });
      const controller = createSelectionController(deps);
      controller.selectUnit('u1');

      controller.executeAnimatedUnitMove('u1', () => moveExhausting(deps, 'u1', 2));
      vi.runAllTimers();

      expect(deps.selection.getSelectedUnitId()).toBe('u1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('#1039: an exhausting move with no other actionable unit clears the selection', () => {
    vi.useFakeTimers();
    try {
      const state = makeFixture();
      placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 }, movementPointsLeft: 1 });
      document.body.innerHTML = '<div id="info-panel"></div>';
      const deps = baseDeps(state, { renderLoop: droppedCallbackRenderer() });
      const controller = createSelectionController(deps);
      controller.selectUnit('u1');

      controller.executeAnimatedUnitMove('u1', () => moveExhausting(deps, 'u1', 0));
      vi.runAllTimers();

      expect(deps.selection.getSelectedUnitId()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('#1039: a failed move does not schedule a focus change', () => {
    vi.useFakeTimers();
    try {
      const state = makeFixture();
      placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 }, movementPointsLeft: 1 });
      placePlayerUnit(state, 'u2', { position: { q: 5, r: 0 }, movementPointsLeft: 2 });
      document.body.innerHTML = '<div id="info-panel"></div>';
      const deps = baseDeps(state, { renderLoop: droppedCallbackRenderer() });
      const controller = createSelectionController(deps);
      controller.selectUnit('u1');

      controller.executeAnimatedUnitMove('u1', () => ({
        ok: false, reason: 'occupied', message: 'Blocked.',
        from: { q: 0, r: 0 }, to: { q: 1, r: 0 }, path: [], revealedTiles: [], discoveredWonders: [],
      } as unknown as ExecuteUnitMoveResult));
      vi.runAllTimers();

      expect(deps.selection.getSelectedUnitId()).toBe('u1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('#1039: a deferred focus settle that lands after a hot-seat handoff does not touch the next seat', () => {
    vi.useFakeTimers();
    try {
      const state = makeFixture();
      placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 }, movementPointsLeft: 1 });
      // an opponent-owned actionable unit that must NOT be auto-selected
      const tmpl = createUnit('warrior', 'ai-1', { q: 8, r: 0 }, idCounters);
      state.units['enemy-1'] = { ...tmpl, id: 'enemy-1', owner: 'ai-1', position: { q: 8, r: 0 } };
      owned(state.civilizations, 'ai-1').units.push('enemy-1');
      document.body.innerHTML = '<div id="info-panel"></div>';
      const deps = baseDeps(state, { renderLoop: droppedCallbackRenderer() });
      const controller = createSelectionController(deps);
      controller.selectUnit('u1');

      controller.executeAnimatedUnitMove('u1', () => moveExhausting(deps, 'u1', 0));
      // handoff happens before the 400ms settle timer fires
      editSessionState(deps.session, draft => { draft.currentPlayer = 'ai-1'; });
      vi.runAllTimers();

      expect(deps.selection.getSelectedUnitId()).not.toBe('enemy-1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('startAutoExplore arms auto-explore automation, re-selects the unit, and publishes through session subscribers', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1', { movementPointsLeft: 0 });
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    const listener = vi.fn();
    deps.session.subscribe(listener);

    controller.startAutoExplore('u1');

    expect(fixtureValue(deps.session.getState().units.u1).automation?.mode).toBe('auto-explore');
    expect(deps.selection.getSelectedUnitId()).toBe('u1');
    expect(listener).toHaveBeenCalled();
  });

  it('publishes cancellation when an explorer has no legal step', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1', { movementPointsLeft: 2 });
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'ocean';
    fixtureValue(owned(state, 'map').tiles['0,0']).terrain = 'plains';
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const published: GameState[] = [];
    deps.session.subscribe(() => published.push(deps.session.getState()));

    createSelectionController(deps).startAutoExplore('u1');

    expect(published.length).toBeGreaterThanOrEqual(1);
    expect(published.at(-1)).toBe(deps.session.getState());
    expect(fixtureValue(deps.session.getState().units.u1).automation).toBeUndefined();
  });

  it('cancelAutoExplore clears automation, re-selects only if currently selected, and publishes through session subscribers', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1', { automation: { mode: 'auto-explore', startedTurn: 1, lastTargets: [] } });
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    controller.selectUnit('u1');
    const listener = vi.fn();
    deps.session.subscribe(listener);

    controller.cancelAutoExplore('u1');

    expect(fixtureValue(deps.session.getState().units.u1).automation).toBeUndefined();
    expect(deps.selection.getSelectedUnitId()).toBe('u1');
    expect(listener).toHaveBeenCalled();
  });

  it('cancelJourney clears automation via a committed state change', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u1', { automation: { mode: 'journey', destination: { q: 3, r: 3 } } as never });
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);
    controller.selectUnit('u1');

    controller.cancelJourney('u1');

    expect(fixtureValue(deps.session.getState().units.u1).automation).toBeUndefined();
    expect(deps.renderLoop.setJourneyPath).toHaveBeenCalledWith(null);
  });

  it('cancelAutoExplore and cancelJourney ignore mismatched automation modes and non-owned units', () => {
    const state = makeFixture();
    placePlayerUnit(state, 'u-explore', { automation: { mode: 'auto-explore', startedTurn: 1, lastTargets: [] } });
    placePlayerUnit(state, 'u-journey', { automation: { mode: 'journey', destination: { q: 3, r: 3 } } as never });
    const enemyTemplate = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, idCounters);
    state.units['u-enemy'] = {
      ...enemyTemplate,
      id: 'u-enemy',
      owner: 'ai-1',
      automation: { mode: 'auto-explore', startedTurn: 1, lastTargets: [] },
    };
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);

    const before = deps.session.getState();
    controller.cancelJourney('u-explore');
    controller.cancelAutoExplore('u-journey');
    controller.cancelAutoExplore('u-enemy');

    expect(deps.session.getState()).toBe(before);
    expect(fixtureValue(deps.session.getState().units['u-explore']).automation?.mode).toBe('auto-explore');
    expect(fixtureValue(deps.session.getState().units['u-journey']).automation?.mode).toBe('journey');
    expect(fixtureValue(deps.session.getState().units['u-enemy']).automation?.mode).toBe('auto-explore');
  });

  it('refreshCurrentPlayerVisibility fires at most one resource-discovered tip when fog lifts over multiple tiles', () => {
    const state = makeFixture();
    document.body.innerHTML = '<div id="info-panel"></div>';
    const deps = baseDeps(state);
    const controller = createSelectionController(deps);

    expect(() => controller.refreshCurrentPlayerVisibility()).not.toThrow();
    expect(deps.scanBeastSightings).toHaveBeenCalledTimes(1);
  });

  describe('stale air actions give typed copy (#1223)', () => {
    function airFixture() {
      const state = makeFixture();
      const template = Object.values(state.cities)[0]!;
      state.cities.airfield = { ...template, id: 'airfield', name: 'Avalon', owner: 'player', position: { q: 3, r: 3 }, buildings: ['airfield'] };
      state.cities.reserve = { ...template, id: 'reserve', name: 'Reserve', owner: 'player', position: { q: 5, r: 3 }, buildings: ['airfield'] };
      owned(state.civilizations, 'player').cities = ['airfield', 'reserve'];
      placePlayerUnit(state, 'fighter', {
        type: 'biplane', position: { q: 3, r: 3 }, airBase: { kind: 'city', cityId: 'airfield' },
      });
      document.body.innerHTML = '<div id="info-panel"></div>';
      const deps = baseDeps(state);
      const controller = createSelectionController(deps);
      controller.selectUnit('fighter');
      const spend = () => {
        const live = deps.session.getState();
        deps.session.commit({ ...live, units: { ...live.units, fighter: { ...live.units.fighter!, hasActed: true } } });
      };
      return { deps, controller, spend };
    }

    it('Intercept clicked after the fighter already acted explains why instead of a generic refusal', () => {
      const { deps, spend } = airFixture();
      const panel = document.getElementById('info-panel')!;
      const button = findButtonByText(panel, 'Intercept');
      spend();
      vi.mocked(deps.showNotification).mockClear();
      const before = deps.session.getState();

      button.click();

      expect(deps.showNotification).toHaveBeenCalledWith(AIR_MISSION_FAILURE_MESSAGES['already-acted'], 'warning');
      expect(deps.session.getState()).toBe(before);
    });

    it('ignores a stale intercept button after the airfield changes hands', () => {
      const { deps } = airFixture();
      const panel = fixtureValue(document.getElementById('info-panel') ?? undefined);
      const button = findButtonByText(panel, 'Intercept');
      const live = deps.session.getState();
      const base = fixtureValue(live.cities.airfield);
      deps.session.commit({ ...live, cities: { ...live.cities, airfield: { ...base, owner: 'ai-1' } } });
      vi.mocked(deps.showNotification).mockClear();
      const before = deps.session.getState();

      button.click();

      expect(deps.session.getState()).toBe(before);
      expect(deps.showNotification).not.toHaveBeenCalled();
    });

    it('Rebase clicked after the fighter already acted explains why instead of a generic refusal', () => {
      const { deps, spend } = airFixture();
      const panel = document.getElementById('info-panel')!;
      const button = Array.from(panel.querySelectorAll('button')).find(b => (b.textContent ?? '').startsWith('Rebase: Reserve'));
      expect(button).toBeDefined();
      spend();
      vi.mocked(deps.showNotification).mockClear();
      const before = deps.session.getState();

      (button as HTMLButtonElement).click();

      expect(deps.showNotification).toHaveBeenCalledWith(AIR_MISSION_FAILURE_MESSAGES['already-acted'], 'warning');
      expect(deps.session.getState()).toBe(before);
    });
  });

  describe('Prepare Strategic Launch (#545 MR4)', () => {
    it('drives the full flow from the submarine action button to a committed strike', () => {
      const state = makeFixture();
      const targetPos = { q: 1, r: 1 };
      placePlayerUnit(state, 'sub-1', { type: 'missile_submarine', position: { q: 0, r: 0 } });
      state.cities.target = { ...Object.values(state.cities)[0]!, id: 'target', name: 'Target City', owner: 'ai-1', position: targetPos };
      owned(state.civilizations, 'ai-1').cities = ['target'];
      owned(state.civilizations, 'player').strategicArsenal = 1;
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
      owned(state.civilizations, 'player').visibility = { tiles: { [hexKey(targetPos)]: 'visible' }, lastSeen: {} };
      document.body.innerHTML = '<div id="info-panel"></div>';
      const deps = baseDeps(state);
      const controller = createSelectionController(deps);

      controller.selectUnit('sub-1');
      findButtonByText(document.getElementById('info-panel')!, 'Prepare Strategic Launch').click();

      const targetRow = deps.uiLayer.querySelector('[data-target-city-id="target"]') as HTMLElement;
      expect(targetRow).toBeTruthy();
      targetRow.click();
      (deps.uiLayer.querySelector('[data-action="advance-to-confirm"]') as HTMLElement).click();
      (deps.uiLayer.querySelector('[data-action="confirm-launch"]') as HTMLElement).click();

      expect(fixtureValue(deps.session.getState().cities.target).hp).toBe(1);
      expect(fixtureValue(deps.session.getState().civilizations.player).strategicArsenal).toBe(0);
      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.relationships['ai-1']).toBe(-60);
      expect(deps.showNotification).toHaveBeenCalledWith('Strategic strike launched.', 'warning');
    });
  });

  describe('onSetDisguise', () => {
    it('sets the disguise and marks the unit acted, publishing through session subscribers', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'spy-1', { type: 'spy_informant', position: { q: 0, r: 0 } });
      state.espionage = { player: createEspionageCivState() };
      owned(state.espionage, 'player').spies['spy-1'] = {
        id: 'spy-1', owner: 'player', name: 'Agent', unitType: 'spy_informant',
        targetCivId: null, targetCityId: null, position: null,
        status: 'idle', experience: 0, currentMission: null,
        cooldownTurns: 0, promotion: undefined, promotionAvailable: false, feedsFalseIntel: false,
      };
      document.body.innerHTML = '<div id="info-panel"></div>';
      const deps = baseDeps(state);
      const controller = createSelectionController(deps);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.selectUnit('spy-1');
      const panel = document.getElementById('info-panel')!;
      findButtonByText(panel, 'As Warrior').click();

      const updated = deps.session.getState();
      expect(fixtureValue(fixtureValue(updated.espionage!.player).spies['spy-1']).disguiseAs).toBe('warrior');
      expect(fixtureValue(updated.units['spy-1']).hasActed).toBe(true);
      expect(listener).toHaveBeenCalled();
    });
  });

  describe('onInfiltrate', () => {
    it('era-2+ unit types remove the unit from the map and station the spy (removeUnitFromMap branch)', () => {
      const found = tryUntilInfiltrate('spy_informant', (state, uid) => state.units[uid] === undefined);
      expect(found).not.toBeNull();
      const state = found!.deps.session.getState();
      expect(fixtureValue(state.civilizations.player).units).not.toContain(found!.uid);
      expect(fixtureValue(fixtureValue(state.espionage!.player).spies[found!.uid]).status).toBe('stationed');
    });

    it('era-1 scout infiltration embeds the spy off the map like every other type (#1693)', () => {
      const found = tryUntilInfiltrate(
        'spy_scout',
        (state, uid) => state.units[uid] === undefined
          && fixtureValue(state.espionage!.player).spies[uid]?.status === 'stationed',
      );
      expect(found).not.toBeNull();
      const state = found!.deps.session.getState();
      expect(fixtureValue(state.civilizations.player).units).not.toContain(found!.uid);
      expect(fixtureValue(fixtureValue(state.espionage!.player).spies[found!.uid]).infiltrationCityId).toBe('enemy-city');
    });

    it('a caught spy is removed from the map (caught branch)', () => {
      const found = tryUntilInfiltrate('spy_scout', (state, uid) => fixtureValue(state.espionage!.player).spies[uid]?.status === 'captured');
      expect(found).not.toBeNull();
      expect(found!.deps.session.getState().units[found!.uid]).toBeUndefined();
    });

    it('espionage:spy-caught-infiltrating fires only after the mutation is published, so listeners observe post-commit state', () => {
      let capturedUnitAtEmitTime: unknown;
      const found = tryUntilInfiltrate(
        'spy_scout',
        (state, uid) => fixtureValue(state.espionage!.player).spies[uid]?.status === 'captured',
        deps => {
          deps.bus.on('espionage:spy-caught-infiltrating', ({ spyId }) => {
            // A synchronous listener firing before session.commit() would still see the unit on the map.
            capturedUnitAtEmitTime = deps.session.getState().units[spyId];
          });
        },
      );
      expect(found).not.toBeNull();
      expect(capturedUnitAtEmitTime).toBeUndefined();
    });

    it('a failed-but-not-caught attempt marks the unit acted and keeps it on the map (default branch)', () => {
      const found = tryUntilInfiltrate(
        'spy_scout',
        (state, uid) => state.units[uid] !== undefined && fixtureValue(state.espionage!.player).spies[uid]?.status === 'cooldown',
      );
      expect(found).not.toBeNull();
      expect(fixtureValue(found!.deps.session.getState().units[found!.uid]).hasActed).toBe(true);
    });
  });

  describe('onInfiltrate works from the tile next to the city', () => {
    // (0,0) is the enemy city and the spy stands at SPY_POST (1,0). The other neighbours are water.
    const landAroundCity = (deps: SelectionControllerDeps) => editSessionState(deps.session, state => {
      for (const coord of [{ q: 0, r: 0 }, ...hexNeighbors({ q: 0, r: 0 })]) {
        const open = hexKey(coord) === hexKey(SPY_POST) || hexKey(coord) === '0,0';
        owned(state, 'map').tiles[hexKey(coord)] = {
          coord, terrain: open ? 'plains' : 'ocean', elevation: 'lowland', resource: null, improvement: 'none',
          owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
        };
      }
    });

    it('a failed, uncaught spy lies low where it stands, outside the city', () => {
      const found = tryUntilInfiltrate(
        'spy_scout',
        (state, uid) => state.units[uid] !== undefined && fixtureValue(state.espionage!.player).spies[uid]?.status === 'cooldown',
        landAroundCity,
      );
      expect(found).not.toBeNull();
      const state = found!.deps.session.getState();
      expect(fixtureValue(state.units[found!.uid]).position).toEqual(SPY_POST);
      expect(fixtureValue(state.units[found!.uid]).hasActed).toBe(true);
      // The enemy can still train in its own city without a mixed-owner stack.
      const trained = completeUnitProduction(state, { civId: 'ai-1', cityId: 'enemy-city', unitType: 'warrior' });
      expect(trained.ok).toBe(true);
      if (trained.ok) assertNoIllegalBlockingOccupancy(trained.state);
    });

    it('offers no Infiltrate button to a spy that is not next to a rival city', () => {
      const state = makeFixture();
      const template = Object.values(state.cities)[0]!;
      state.cities['enemy-city'] = { ...template, id: 'enemy-city', owner: 'ai-1', position: { q: 0, r: 0 } };
      placePlayerUnit(state, 'far-spy', { type: 'spy_scout', position: { q: 3, r: 0 } });
      state.espionage = { player: createEspionageCivState() };
      owned(state.espionage, 'player').spies['far-spy'] = {
        id: 'far-spy', owner: 'player', name: 'Agent', unitType: 'spy_scout',
        targetCivId: null, targetCityId: null, position: null,
        status: 'idle', experience: 0, currentMission: null,
        cooldownTurns: 0, promotion: undefined, promotionAvailable: false, feedsFalseIntel: false,
      };
      document.body.innerHTML = '<div id="info-panel"></div>';
      const controller = createSelectionController(baseDeps(state));
      controller.selectUnit('far-spy');
      const labels = [...document.getElementById('info-panel')!.querySelectorAll('button')].map(b => b.textContent);
      expect(labels.some(label => label?.startsWith('Infiltrate'))).toBe(false);
    });

    it('era-1 scout success still reveals the land around the city (#1693 regression)', () => {
      const found = tryUntilInfiltrate(
        'spy_scout',
        (state, uid) => state.units[uid] === undefined && fixtureValue(state.espionage!.player).spies[uid]?.status === 'stationed',
        landAroundCity,
      );
      expect(found).not.toBeNull();
      const visibility = fixtureValue(found!.deps.session.getState().civilizations.player).visibility.tiles;
      expect(visibility['0,0']).toBe('visible');
      expect(visibility['0,2']).toBe('visible');
    });
  });

  describe('onEmbed', () => {
    it('embeds the spy, removes the unit from the map, and publishes through session subscribers', () => {
      const state = makeFixture();
      const template = Object.values(state.cities)[0]!;
      state.cities['friendly-city'] = { ...template, id: 'friendly-city', owner: 'player', position: { q: 0, r: 0 } };
      owned(state.civilizations, 'player').cities = ['friendly-city'];
      placePlayerUnit(state, 'spy-1', { type: 'spy_scout', position: { q: 0, r: 0 } });
      state.espionage = { player: createEspionageCivState() };
      owned(state.espionage, 'player').spies['spy-1'] = {
        id: 'spy-1', owner: 'player', name: 'Agent', unitType: 'spy_scout',
        targetCivId: null, targetCityId: null, position: null,
        status: 'idle', experience: 0, currentMission: null,
        cooldownTurns: 0, promotion: undefined, promotionAvailable: false, feedsFalseIntel: false,
      };
      document.body.innerHTML = '<div id="info-panel"></div>';
      const deps = baseDeps(state);
      const controller = createSelectionController(deps);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.selectUnit('spy-1');
      const panel = document.getElementById('info-panel')!;
      findButtonByText(panel, 'Embed (counter-espionage)').click();

      const updated = deps.session.getState();
      expect(updated.units['spy-1']).toBeUndefined();
      expect(fixtureValue(updated.civilizations.player).units).not.toContain('spy-1');
      expect(fixtureValue(fixtureValue(updated.espionage!.player).spies['spy-1']).status).toBe('embedded');
      expect(listener).toHaveBeenCalled();
    });

    it('omits distant full transports from the land unit action list while keeping adjacent full transports disabled (#1941)', () => {
      const state = makeFixture();
      owned(state, 'map').tiles['0,0'] = { ...draftOf(fixtureValue(state.map.tiles['0,0'])), terrain: 'grassland', owner: 'player' };
      owned(state, 'map').tiles['1,0'] = { ...draftOf(fixtureValue(state.map.tiles['1,0'])), terrain: 'coast', owner: null };
      owned(state, 'map').tiles['9,9'] = { ...draftOf(fixtureValue(state.map.tiles['9,9'])), terrain: 'ocean', owner: null };
      placePlayerUnit(state, 'warrior-1', { type: 'warrior', position: { q: 0, r: 0 }, movementPointsLeft: 2 });
      // Distant full transport across the map — must NOT appear
      placePlayerUnit(state, 'far-cargo', { type: 'cavalry', position: { q: 9, r: 9 }, transportId: 'far-galleon' });
      placePlayerUnit(state, 'far-galleon', { type: 'transport', position: { q: 9, r: 9 }, cargoUnitIds: ['far-cargo'] });
      // Adjacent full transport — SHOULD appear disabled with slot reason
      placePlayerUnit(state, 'near-cargo', { type: 'cavalry', position: { q: 1, r: 0 }, transportId: 'near-full' });
      placePlayerUnit(state, 'near-full', { type: 'transport', position: { q: 1, r: 0 }, cargoUnitIds: ['near-cargo'] });

      document.body.innerHTML = '<div id="info-panel"></div>';
      const deps = baseDeps(state);
      const controller = createSelectionController(deps);
      controller.selectUnit('warrior-1');

      const panel = document.getElementById('info-panel')!;
      const loadButtons = Array.from(panel.querySelectorAll('button'))
        .filter(btn => btn.textContent?.includes('Load onto'));
      expect(loadButtons).toHaveLength(1);
      expect(loadButtons[0]!.disabled).toBe(true);
      expect(loadButtons[0]!.textContent).toContain('needs 1 slots, 0 remaining');
    });
  });

  describe('pending move-settle timer cancellation', () => {
    it('cancels the 400ms post-move focus jump when the player selects another unit or deselects', () => {
      vi.useFakeTimers();
      try {
        const state = makeFixture();
        placePlayerUnit(state, 'mover', { type: 'warrior', position: { q: 0, r: 0 }, movementPointsLeft: 0 });
        placePlayerUnit(state, 'picked', { type: 'warrior', position: { q: 1, r: 0 }, movementPointsLeft: 2 });
        placePlayerUnit(state, 'other', { type: 'warrior', position: { q: 2, r: 0 }, movementPointsLeft: 2 });
        document.body.innerHTML = '<div id="info-panel"></div>';
        const deps = baseDeps(state);
        const controller = createSelectionController(deps);

        // Move completes with 0 movement left, scheduling settleFocusAfterMove('mover') at 400ms.
        controller.executeAnimatedUnitMove('mover', () => ({
          ok: true,
          path: [{ q: 0, r: 0 }, { q: 0, r: 1 }],
          state: deps.session.getState(),
        } as never));

        // Within 400ms the player explicitly selects 'picked'; the old move timer must NOT hijack focus.
        controller.selectUnit('picked');
        vi.advanceTimersByTime(500);
        expect(deps.selection.getSelectedUnitId()).toBe('picked');

        // Start another move, then deselect within 400ms; the timer must NOT re-select a unit.
        controller.executeAnimatedUnitMove('mover', () => ({
          ok: true,
          path: [{ q: 0, r: 0 }, { q: 0, r: 1 }],
          state: deps.session.getState(),
        } as never));
        controller.deselectUnit();
        vi.advanceTimersByTime(500);
        expect(deps.selection.getSelectedUnitId()).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('cancels scheduleSelectNextUnit on selectUnit, deselectUnit, and turn/seat change', () => {
      vi.useFakeTimers();
      try {
        const state = makeFixture();
        placePlayerUnit(state, 'u1', { type: 'warrior', position: { q: 0, r: 0 }, movementPointsLeft: 2 });
        placePlayerUnit(state, 'u2', { type: 'warrior', position: { q: 1, r: 0 }, movementPointsLeft: 2 });
        document.body.innerHTML = '<div id="info-panel"></div>';
        const deps = baseDeps(state);
        const controller = createSelectionController(deps);

        // Cancelled by explicit selectUnit
        controller.scheduleSelectNextUnit();
        controller.selectUnit('u2');
        vi.advanceTimersByTime(500);
        expect(deps.selection.getSelectedUnitId()).toBe('u2');

        // Cancelled by deselectUnit
        controller.scheduleSelectNextUnit();
        controller.deselectUnit();
        vi.advanceTimersByTime(500);
        expect(deps.selection.getSelectedUnitId()).toBeNull();

        // Ignored after turn change
        controller.scheduleSelectNextUnit();
        deps.session.commit({ ...deps.session.getState(), turn: deps.session.getState().turn + 1 });
        vi.advanceTimersByTime(500);
        expect(deps.selection.getSelectedUnitId()).toBeNull();

        // Fires normally when uninterrupted
        controller.scheduleSelectNextUnit();
        vi.advanceTimersByTime(500);
        expect(deps.selection.getSelectedUnitId()).toBe('u1');
      } finally {
        vi.useRealTimers();
      }
    });

    it('releases deferred ceremonies when executeAnimatedUnitMove finishes with a degenerate path', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'mover', { type: 'warrior', position: { q: 0, r: 0 }, movementPointsLeft: 1 });
      document.body.innerHTML = '<div id="info-panel"></div>';
      const deps = baseDeps(state);
      const controller = createSelectionController(deps);

      controller.executeAnimatedUnitMove('mover', () => ({
        ok: true,
        path: [{ q: 0, r: 0 }],
        state: deps.session.getState(),
      } as never));

      expect(deps.ceremonies.beginDeferredAction).toHaveBeenCalledTimes(1);
      expect(deps.ceremonies.endAction).toHaveBeenCalledTimes(1);
    });

    it('ignores a pending focus task after a new playthrough starts on the same turn and seat', () => {
      vi.useFakeTimers();
      try {
        const state = makeFixture();
        state.playthroughId = 'playthrough-1';
        placePlayerUnit(state, 'u1', { type: 'warrior', position: { q: 0, r: 0 }, movementPointsLeft: 2 });
        document.body.innerHTML = '<div id="info-panel"></div>';
        const deps = baseDeps(state);
        const controller = createSelectionController(deps);

        controller.scheduleSelectNextUnit();
        deps.session.commit({ ...deps.session.getState(), playthroughId: 'playthrough-2' });
        vi.advanceTimersByTime(500);
        expect(deps.selection.getSelectedUnitId()).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('selectNextUnit skips animating units and avoids panning or deselecting when every unmoved unit is moving', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'moving-u', { type: 'warrior', position: { q: 0, r: 0 }, movementPointsLeft: 2 });
      placePlayerUnit(state, 'ready-u', { type: 'warrior', position: { q: 3, r: 0 }, movementPointsLeft: 2 });
      document.body.innerHTML = '<div id="info-panel"></div>';
      const movingIds = new Set<string>(['moving-u']);
      const deps = baseDeps(state, {
        renderLoop: {
          ...baseDeps(state).renderLoop,
          hasMovingUnit: vi.fn((id: string) => movingIds.has(id)),
        },
      });
      const controller = createSelectionController(deps);

      controller.selectNextUnit();
      expect(deps.selection.getSelectedUnitId()).toBe('ready-u');
      expect(deps.renderLoop.camera.centerOn).toHaveBeenCalledWith({ q: 3, r: 0 });
      expect(deps.showNotification).not.toHaveBeenCalledWith('Unit is moving.', 'info');

      // When every unmoved unit is animating, keep current selection and avoid panning or toasting.
      vi.mocked(deps.renderLoop.camera.centerOn).mockClear();
      movingIds.add('ready-u');
      controller.selectNextUnit();
      expect(deps.selection.getSelectedUnitId()).toBe('ready-u');
      expect(deps.renderLoop.camera.centerOn).not.toHaveBeenCalled();
      expect(deps.showNotification).not.toHaveBeenCalledWith('Unit is moving.', 'info');
    });

    it('clears guided-move mode when a move fails so a subsequent spent move still settles focus to the next unit', () => {
      vi.useFakeTimers();
      try {
        const state = makeFixture();
        placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 }, movementPointsLeft: 1 });
        placePlayerUnit(state, 'u2', { position: { q: 5, r: 0 }, movementPointsLeft: 2 });
        document.body.innerHTML = '<div id="info-panel"></div>';
        const deps = baseDeps(state, { renderLoop: droppedCallbackRenderer() });
        const controller = createSelectionController(deps);

        controller.selectUnit('u1');
        // Arm guided move via the Move Focus button rendered in the unit info panel.
        const focusBtn = findButtonByText(document.getElementById('info-panel')!, 'Move');
        focusBtn.click();

        // First move fails -> must clear guidedMoveTarget.
        controller.executeAnimatedUnitMove('u1', () => ({
          ok: false, reason: 'occupied', message: 'Blocked.',
          from: { q: 0, r: 0 }, to: { q: 1, r: 0 }, path: [], revealedTiles: [], discoveredWonders: [],
        } as unknown as ExecuteUnitMoveResult));

        // Second move succeeds and exhausts movement -> must run standard settle (advance to u2), not guided refresh.
        controller.executeAnimatedUnitMove('u1', () => moveExhausting(deps, 'u1', 0));
        vi.runAllTimers();

        expect(deps.selection.getSelectedUnitId()).toBe('u2');
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
