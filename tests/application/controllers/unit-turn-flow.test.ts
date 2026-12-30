import type { WorkingState } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { createUnitTurnFlow, type UnitTurnFlowDeps } from '@/application/controllers/unit-turn-flow';
import { panelViews } from '@/adapters/ui/panel-views';
import { createGameSession } from '@/application/game-session';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function clickButtonWithText(container: ParentNode, text: string): void {
  const button = Array.from(container.querySelectorAll('button')).find(candidate => candidate.textContent === text);
  expect(button).toBeDefined();
  button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

function makeState(): WorkingState {
  const scout = { ...createUnit('scout', 'player', { q: 2, r: 3 }, mkC()), id: 'unit-scout', health: 50 };
  const warrior = { ...createUnit('warrior', 'player', { q: 4, r: 3 }, mkC()), id: 'unit-warrior' };
  const playerSettler = { ...createUnit('settler', 'player', { q: 3, r: 3 }, mkC()), id: 'unit-player-settler' };
  const enemy = { ...createUnit('warrior', 'ai-1', { q: 7, r: 7 }, mkC()), id: 'unit-enemy' };
  const aiSettler = { ...createUnit('settler', 'ai-1', { q: 8, r: 7 }, mkC()), id: 'unit-ai-settler' };
  return {
    turn: 1,
    era: 1,
    currentPlayer: 'player',
    gameOver: false,
    winner: null,
    map: { width: 10, height: 10, wrapsHorizontally: false, rivers: [], tiles: {} },
    units: {
      [scout.id]: scout,
      [warrior.id]: warrior,
      [playerSettler.id]: playerSettler,
      [enemy.id]: enemy,
      [aiSettler.id]: aiSettler,
    },
    cities: {},
    civilizations: {
      player: {
        id: 'player',
        name: 'Player',
        civType: 'rome',
        isHuman: true,
        color: '#fff',
        cities: [],
        units: [scout.id, warrior.id, playerSettler.id],
        gold: 0,
        score: 0,
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [] },
        visibility: { tiles: {} },
        diplomacy: {
          relationships: {}, atWarWith: [], treaties: [], tradeRoutes: [], diplomaticCapital: 0, events: [],
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 },
        },
      },
      'ai-1': {
        id: 'ai-1',
        name: 'AI',
        civType: 'greece',
        color: '#f00',
        cities: [],
        units: [enemy.id, aiSettler.id],
        gold: 0,
        score: 0,
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [] },
        visibility: { tiles: {} },
        diplomacy: {
          relationships: {}, atWarWith: [], treaties: [], tradeRoutes: [], diplomaticCapital: 0, events: [],
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 },
        },
      },
    },
    minorCivs: {},
    barbarianCamps: {},
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    embargoes: [],
    defensiveLeagues: [],
    pendingEvents: undefined,
    settings: {
      mapSize: 'small',
      soundEnabled: false,
      musicEnabled: false,
      musicVolume: 0,
      sfxVolume: 0,
      tutorialEnabled: false,
      advisorsEnabled: {},
      councilTalkLevel: 'minimal',
    },
  } as unknown as WorkingState;
}

function makeFlow(initialState: GameState, bus?: EventBus) {
  const session = createGameSession(initialState);
  let selectedUnitId: string | null = 'unit-scout';
  const overlayStates: Array<string | null> = [];
  const calls = {
    selectUnit: vi.fn((unitId: string) => { selectedUnitId = unitId; }),
    deselectUnit: vi.fn(() => { selectedUnitId = null; }),
    selectNextUnit: vi.fn(),
    centerOn: vi.fn(),
    refreshVisibility: vi.fn(),
    setRenderState: vi.fn(),
    updateHUD: vi.fn(),
    showNotification: vi.fn(),
    endTurn: vi.fn(),
  };
  const deps: UnitTurnFlowDeps = {
    uiLayer: document.body,
    views: panelViews.unitTurn,
    getState: () => session.getState(),
    commit: next => session.commit(next),
    batch: fn => session.batch(fn),
    getSelectedUnitId: () => selectedUnitId,
    selectUnit: calls.selectUnit,
    deselectUnit: calls.deselectUnit,
    selectNextUnit: calls.selectNextUnit,
    centerOn: calls.centerOn,
    refreshVisibility: calls.refreshVisibility,
    showNotification: calls.showNotification,
    setBlockingOverlay: id => { overlayStates.push(id); },
    endTurn: calls.endTurn,
    bus,
  };

  // Mirrors bootstrap.ts: the renderer and HUD are session subscribers (#1015).
  session.subscribe(next => calls.setRenderState(next));
  session.subscribe(() => calls.updateHUD());

  return {
    flow: createUnitTurnFlow(deps),
    getState: () => session.getState(),
    commit: (state: GameState) => session.commit(state),
    calls,
    overlayStates,
  };
}

describe('unit-turn-flow', () => {
  afterEach(() => {
    document.body.textContent = '';
  });

  it('skips the selected unit, updates render/HUD, and advances unit cycling', () => {
    const { flow, getState, calls } = makeFlow(makeState());

    flow.skipUnitAction('unit-scout');

    expect(fixtureValue(getState().units['unit-scout']).skippedTurn).toBe(true);
    expect(fixtureValue(getState().units['unit-scout']).hasMoved).toBe(false);
    expect(fixtureValue(getState().units['unit-scout']).hasActed).toBe(false);
    expect(calls.setRenderState).toHaveBeenCalledWith(getState());
    expect(calls.updateHUD).toHaveBeenCalledTimes(1);
    expect(calls.selectNextUnit).toHaveBeenCalledTimes(1);
  });

  it('opens delete confirmation without mutating state and clears overlay on cancel', () => {
    const { flow, getState, overlayStates } = makeFlow(makeState());

    flow.showDeleteUnitConfirmation('unit-scout');

    expect(document.querySelector('#unit-delete-confirmation-panel')).toBeTruthy();
    expect(getState().units['unit-scout']).toBeDefined();
    expect(overlayStates).toEqual(['unit-delete-confirmation']);

    clickButtonWithText(document.body, 'Cancel');

    expect(getState().units['unit-scout']).toBeDefined();
    expect(document.querySelector('#unit-delete-confirmation-panel')).toBeNull();
    expect(overlayStates).toEqual(['unit-delete-confirmation', null]);
  });

  it('the delete confirmation names every other unit the removal takes with it (#1014)', () => {
    const state = makeState();
    const anchor = state.units['unit-warrior'];
    const transport = { ...createUnit('transport', 'player', fixtureValue(anchor).position, mkC()), id: 'unit-transport', cargoUnitIds: ['unit-cargo'] };
    const cargo = { ...createUnit('archer', 'player', fixtureValue(anchor).position, mkC()), id: 'unit-cargo', transportId: transport.id };
    state.units[transport.id] = transport;
    state.units[cargo.id] = cargo;
    owned(state.civilizations, 'player').units.push(transport.id, cargo.id);
    const { flow } = makeFlow(state);

    flow.showDeleteUnitConfirmation('unit-transport');

    const panelText = document.querySelector('#unit-delete-confirmation-panel')?.textContent ?? '';
    expect(panelText).toMatch(/also remove 1 other unit it carries or hosts: Archer/);
  });

  it('a unit that takes nothing with it gets no cascade sentence', () => {
    const { flow } = makeFlow(makeState());

    flow.showDeleteUnitConfirmation('unit-scout');

    expect(document.querySelector('#unit-delete-confirmation-panel')?.textContent ?? '').not.toMatch(/also remove/);
  });

  it('confirms deletion, refreshes visibility, clears overlay, and advances unit cycling', () => {
    const { flow, getState, calls, overlayStates } = makeFlow(makeState());

    flow.showDeleteUnitConfirmation('unit-scout');
    clickButtonWithText(document.body, 'Delete Unit');

    expect(getState().units['unit-scout']).toBeUndefined();
    expect(fixtureValue(getState().civilizations.player).units).not.toContain('unit-scout');
    expect(calls.refreshVisibility).toHaveBeenCalledTimes(1);
    expect(calls.setRenderState).toHaveBeenCalledWith(getState());
    expect(calls.updateHUD).toHaveBeenCalledTimes(1);
    expect(calls.deselectUnit).toHaveBeenCalledTimes(1);
    expect(calls.selectNextUnit).toHaveBeenCalledTimes(1);
    expect(overlayStates).toEqual(['unit-delete-confirmation', null]);
  });

  it('warns before deleting the final viable settler and emits its defeat once on confirmation', () => {
    const state = makeState();
    const settler = createUnit('settler', 'player', { q: 2, r: 3 }, mkC());
    state.units = { [settler.id]: settler, 'unit-ai-settler': fixtureValue(state.units['unit-ai-settler']) };
    owned(state.civilizations, 'player').units = [settler.id];
    const bus = new EventBus();
    const eliminated = vi.fn();
    bus.on('civ:eliminated', eliminated);
    const { flow, getState } = makeFlow(state, bus);

    flow.showDeleteUnitConfirmation(settler.id);

    expect(document.body.textContent).toContain(
      'This is your last city-founding settler. Removing it will end your civilization and its remaining units will stand down.',
    );
    clickButtonWithText(document.body, 'Cancel');
    expect(getState().units[settler.id]).toBeDefined();

    flow.showDeleteUnitConfirmation(settler.id);
    clickButtonWithText(document.body, 'Delete Unit');
    expect(getState().units[settler.id]).toBeUndefined();
    expect(eliminated).toHaveBeenCalledTimes(1);
    expect(eliminated).toHaveBeenCalledWith({ civId: 'player', eliminatedBy: null });
  });

  it('selects and centers the idle unit chosen in the review without advancing', () => {
    const { flow, calls, overlayStates } = makeFlow(makeState());

    const blocked = flow.showEndTurnUnitWarningIfNeeded();

    expect(blocked).toBe(true);
    expect(document.body.textContent).toContain('Unit orders are optional.');
    expect(overlayStates).toEqual(['end-turn-warning']);

    clickButtonWithText(document.body, 'Warrior at 4, 3 · 100 HP');

    expect(document.querySelector('#end-turn-warning-panel')).toBeNull();
    expect(calls.selectUnit).toHaveBeenCalledExactlyOnceWith('unit-warrior');
    expect(calls.centerOn).toHaveBeenCalledExactlyOnceWith({ q: 4, r: 3 });
    expect(calls.endTurn).not.toHaveBeenCalled();
    expect(overlayStates).toEqual(['end-turn-warning', null]);
  });

  it('does not act on a row from a previous viewer', () => {
    const { flow, calls, getState, commit } = makeFlow(makeState());
    flow.showEndTurnUnitWarningIfNeeded();
    const row = [...document.querySelectorAll('button')].find(button =>
      button.textContent === 'Warrior at 4, 3 · 100 HP');
    expect(row).toBeDefined();

    commit({ ...getState(), currentPlayer: 'ai-1' });
    row!.click();

    expect(calls.selectUnit).not.toHaveBeenCalled();
    expect(calls.centerOn).not.toHaveBeenCalled();
  });

  it('bypasses only the unit warning when End Turn Anyway is clicked', () => {
    const { flow, calls, overlayStates } = makeFlow(makeState());

    flow.showEndTurnUnitWarningIfNeeded();
    clickButtonWithText(document.body, 'End Turn Anyway');

    expect(document.querySelector('#end-turn-warning-panel')).toBeNull();
    expect(calls.endTurn).toHaveBeenCalledWith({ allowUnmovedUnits: true });
    expect(overlayStates).toEqual(['end-turn-warning', null]);
  });

  // #787 phase 12 (#794): the blocking overlay is now a reference count, so a
  // second push without a matching pop would leak a phantom blocker. These
  // panels aren't reachable to open twice via the live UI today (each covers
  // its own trigger), but the guard costs nothing and matches the sibling
  // guards showRequiredChoicesIfNeeded/showReligionBoonIfNeeded already use.
  it('re-invoking showDeleteUnitConfirmation while its own panel is open does not push a second blocker', () => {
    const { flow, overlayStates } = makeFlow(makeState());

    flow.showDeleteUnitConfirmation('unit-scout');
    flow.showDeleteUnitConfirmation('unit-scout');

    expect(document.querySelectorAll('#unit-delete-confirmation-panel')).toHaveLength(1);
    expect(overlayStates).toEqual(['unit-delete-confirmation']);
  });

  it('re-invoking showEndTurnUnitWarningIfNeeded while its own panel is open does not push a second blocker', () => {
    const { flow, overlayStates } = makeFlow(makeState());

    expect(flow.showEndTurnUnitWarningIfNeeded()).toBe(true);
    expect(flow.showEndTurnUnitWarningIfNeeded()).toBe(true);

    expect(document.querySelectorAll('#end-turn-warning-panel')).toHaveLength(1);
    expect(overlayStates).toEqual(['end-turn-warning']);
  });

  it('does not show an end-turn warning when all current-player units are moved, acted, or skipped', () => {
    const state = makeState();
    state.units['unit-scout'] = { ...fixtureValue(state.units['unit-scout']), skippedTurn: true, movementPointsLeft: 0 };
    state.units['unit-warrior'] = { ...fixtureValue(state.units['unit-warrior']), hasMoved: true, movementPointsLeft: 0 };
    state.units['unit-player-settler'] = {
      ...fixtureValue(state.units['unit-player-settler']),
      hasMoved: true,
      movementPointsLeft: 0,
    };
    const { flow, overlayStates } = makeFlow(state);

    const blocked = flow.showEndTurnUnitWarningIfNeeded();

    expect(blocked).toBe(false);
    expect(document.querySelector('#end-turn-warning-panel')).toBeNull();
    expect(overlayStates).toEqual([]);
  });

  it('resolves delete confirmation and end-turn warning callbacks at most once so overlays cannot double-pop', () => {
    const { flow, calls, overlayStates } = makeFlow(makeState());

    flow.showDeleteUnitConfirmation('unit-scout');
    const deleteBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Delete Unit')!;
    const cancelDeleteBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Cancel')!;
    deleteBtn.click();
    cancelDeleteBtn.click();
    deleteBtn.click();

    expect(calls.showNotification).toHaveBeenCalledTimes(1);
    expect(overlayStates).toEqual(['unit-delete-confirmation', null]);

    flow.showEndTurnUnitWarningIfNeeded();
    const endTurnBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'End Turn Anyway')!;
    const cancelWarnBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Cancel')!;
    endTurnBtn.click();
    cancelWarnBtn.click();
    endTurnBtn.click();

    expect(calls.endTurn).toHaveBeenCalledTimes(1);
    expect(overlayStates).toEqual(['unit-delete-confirmation', null, 'end-turn-warning', null]);
  });

  it('releases overlays without deleting units or ending turn when playthroughId or seat changes before confirmation', () => {
    const initial = makeState();
    initial.playthroughId = 'run-1';
    const { flow, calls, getState, commit, overlayStates } = makeFlow(initial);

    flow.showDeleteUnitConfirmation('unit-scout');
    const deleteBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Delete Unit')!;
    commit({ ...getState(), playthroughId: 'run-2' });
    deleteBtn.click();

    expect(getState().units['unit-scout']).toBeDefined();
    expect(calls.showNotification).not.toHaveBeenCalled();
    expect(overlayStates).toEqual(['unit-delete-confirmation', null]);

    flow.showEndTurnUnitWarningIfNeeded();
    const endTurnBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'End Turn Anyway')!;
    commit({ ...getState(), currentPlayer: 'ai-1' });
    endTurnBtn.click();

    expect(calls.endTurn).not.toHaveBeenCalled();
    expect(overlayStates).toEqual(['unit-delete-confirmation', null, 'end-turn-warning', null]);
  });

  it('rolls back the blocking overlay when mounting delete confirmation or end-turn warning throws', () => {
    const state = makeState();
    const overlayStates: Array<string | null> = [];
    const flow = createUnitTurnFlow({
      uiLayer: document.body,
      views: {
        unitDeleteConfirmation: () => { throw new Error('delete view failed'); },
        endTurnWarning: () => { throw new Error('warning view failed'); },
      },
      getState: () => state,
      commit: vi.fn(),
      batch: fn => fn(),
      getSelectedUnitId: () => 'unit-scout',
      selectUnit: vi.fn(),
      deselectUnit: vi.fn(),
      selectNextUnit: vi.fn(),
      centerOn: vi.fn(),
      refreshVisibility: vi.fn(),
      showNotification: vi.fn(),
      setBlockingOverlay: id => { overlayStates.push(id); },
      endTurn: vi.fn(),
    });

    expect(() => flow.showDeleteUnitConfirmation('unit-scout')).toThrow('delete view failed');
    expect(() => flow.showEndTurnUnitWarningIfNeeded()).toThrow('warning view failed');
    expect(overlayStates).toEqual(['unit-delete-confirmation', null, 'end-turn-warning', null]);
  });
});
