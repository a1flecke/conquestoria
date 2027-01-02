import { makeSpyFixture, type SpyFixtureOverrides } from '../../helpers/espionage-mission';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { createGameSession } from '@/application/game-session';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { createEspionageCivState, createSpyFromUnit, setDisguise } from '@/systems/espionage-system';
import { projectUnitForPlayer } from '@/domain/visibility/apparent-units.queries';
import { foundReligion } from '@/domain/governance/religion.commands';
import { hexKey } from '@/kernel/hex-utils';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { applyPillageToState } from '@/domain/logistics/pillage.commands';
import { getEmbarkedAssaultTarget } from '@/domain/combat/attack-targeting.queries';
import { isMinorCivAtWar } from '@/domain/civs/minor-civ-hostility.queries';
import { makeReligionFixture } from '../../systems/helpers/religion-fixture';
import type { GameEvents, GameState, HexCoord } from '@/core/types';
import type { ExecuteUnitMoveResult } from '@/domain/units/movement.commands';
import {
  createPlayerActionController,
  type PlayerActionControllerDeps,
} from '@/application/controllers/player-action-controller';
import { getAcceptedCommandsForSession } from '@/application/controllers/command-move-dispatch';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

function fakeFailedMove(message: string): ExecuteUnitMoveResult {
  return {
    ok: false, from: { q: 0, r: 0 }, to: { q: 0, r: 0 }, path: [],
    reason: 'missing-unit', message, revealedTiles: [], discoveredWonders: [],
  };
}

vi.mock('@/application/controllers/unit-turn-flow', () => ({ createUnitTurnFlow: vi.fn(() => ({ mocked: 'unit-turn-flow' })) }));

import { createUnitTurnFlow } from '@/application/controllers/unit-turn-flow';
import { panelViews } from '@/adapters/ui/panel-views';

function mockedCallArg<T = unknown>(mockFn: unknown, callIndex: number, argIndex: number): T {
  return fixtureValue((mockFn as ReturnType<typeof vi.fn>).mock.calls[callIndex])[argIndex] as T;
}

function makeFixture(seed = 'player-action-controller'): { state: WorkingState; aiCivId: string } {
  const state = createNewGame(undefined, seed, 'small');
  state.currentPlayer = 'player';
  const aiCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
  return { state, aiCivId };
}

function placeUnit(state: WorkingState, type: Parameters<typeof createUnit>[0], unitId: string, position: HexCoord, overrides: Partial<GameState['units'][string]> = {}): void {
  const idCounters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
  state.units[unitId] = { ...createUnit(type, 'player', position, idCounters), id: unitId, ...overrides };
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

function placeSpy(state: WorkingState, civId: string, spyId: string, overrides: SpyFixtureOverrides = {}): void {
  const spy = makeSpyFixture(spyId, civId, overrides);
  const existing = state.espionage?.[civId] ?? createEspionageCivState();
  state.espionage = { ...state.espionage, [civId]: { ...existing, spies: { ...existing.spies, [spyId]: spy } } };
}

function makeDeps(state: GameState, overrides: Partial<PlayerActionControllerDeps> = {}) {
  const deps = {
    session: createGameSession(state),
    audio: { playCue: vi.fn() },
    bus: new EventBus(),
    uiLayer: document.createElement('div'),
    panelViews,
    selection: { getSelectedUnitId: vi.fn(() => null), setPendingIntent: vi.fn() },
    selectionController: {
      selectUnit: vi.fn(), deselectUnit: vi.fn(), selectNextUnit: vi.fn(), scheduleSelectNextUnit: vi.fn(), refreshCurrentPlayerVisibility: vi.fn(),
      executeAnimatedUnitMove: vi.fn((_unitId: string, execute: () => ExecuteUnitMoveResult) => execute()), refreshSelectedUnitAfterCombat: vi.fn(),
    },
    turnFlow: { endTurn: vi.fn(() => Promise.resolve()), finalizePendingCityCaptureChoice: vi.fn() },
    hud: { update: vi.fn() },
    renderLoop: { camera: { centerOn: vi.fn() }, setRenderView: vi.fn(), playEffect: vi.fn() },
    showNotification: vi.fn(),
    setBlockingOverlay: vi.fn(),
    currentCiv: vi.fn(() => fixtureValue(state.civilizations[state.currentPlayer])),
    notifier: { choice: vi.fn() },
    advisorSystem: { resetMessage: vi.fn(), check: vi.fn() },
    maybeShowPendingHoardChoice: vi.fn(),
    ...overrides,
  };
  // Mirrors bootstrap.ts: the renderer and HUD are session subscribers, so handlers
  // publish through `commit`/`batch` instead of refreshing by hand (#1015).
  deps.session.subscribe(next => deps.renderLoop.setRenderView(projectMapRenderView(next)));
  deps.session.subscribe(() => deps.hud.update());
  return deps;
}

function build(state: GameState, overrides: Partial<PlayerActionControllerDeps> = {}) {
  const deps = makeDeps(state, overrides);
  const controller = createPlayerActionController(deps);
  return { deps, controller };
}

describe('PlayerActionController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('getUnitTurnFlow', () => {
    it('routes every callback through the real injected deps instead of stale local references', () => {
      const { state } = makeFixture('unit-turn-flow');
      const { deps, controller } = build(state);

      controller.getUnitTurnFlow();

      expect(createUnitTurnFlow).toHaveBeenCalledTimes(1);
      const flowDeps = mockedCallArg<{
        selectUnit: (unitId: string) => void;
        deselectUnit: () => void;
        selectNextUnit: () => void;
        centerOn: (coord: HexCoord) => void;
        refreshVisibility: () => void;
        endTurn: (options: { allowUnmovedUnits?: boolean }) => void;
      }>(createUnitTurnFlow, 0, 0);

      flowDeps.selectUnit('unit-1');
      expect(deps.selectionController.selectUnit).toHaveBeenCalledWith('unit-1');
      flowDeps.deselectUnit();
      expect(deps.selectionController.deselectUnit).toHaveBeenCalledTimes(1);
      flowDeps.selectNextUnit();
      expect(deps.selectionController.selectNextUnit).toHaveBeenCalledTimes(1);
      flowDeps.refreshVisibility();
      expect(deps.selectionController.refreshCurrentPlayerVisibility).toHaveBeenCalledTimes(1);
      flowDeps.centerOn({ q: 2, r: 2 });
      expect(deps.renderLoop.camera.centerOn).toHaveBeenCalledWith({ q: 2, r: 2 });
      flowDeps.endTurn({ allowUnmovedUnits: true });
      expect(deps.turnFlow.endTurn).toHaveBeenCalledWith({ allowUnmovedUnits: true });
    });
  });

  describe('performWorkerAction', () => {
    it('does nothing when no unit is selected', () => {
      const { state } = makeFixture('worker-action-none-selected');
      const { deps, controller } = build(state);

      controller.performWorkerAction('farm');

      expect(deps.showNotification).not.toHaveBeenCalled();
      expect(deps.renderLoop.setRenderView).not.toHaveBeenCalled();
    });

    it('applies a real worker action, refreshes the renderer, and reselects the unit', () => {
      const { state } = makeFixture('worker-action-farm');
      // #982: clear the world's cities so this test's own controlled (0,0) tile can't
      // coincidentally land under a minor-civ city -- placeMinorCivs is now gameId-rooted
      // instead of an under-keyed shared seed, which legitimately relocates where minor
      // civs start (here, a city at exactly (0,0) made applyWorkerAction correctly reject
      // 'farm' as invalid-action on a city-center tile). This test is purely about worker-
      // action wiring, not real-world city layout, so it was never meant to depend on that.
      state.cities = {};
      owned(state, 'map').tiles['0,0'] = {
        coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null,
        improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
      placeUnit(state, 'worker', 'worker-1', { q: 0, r: 0 });
      const { deps, controller } = build(state, { selection: { getSelectedUnitId: vi.fn(() => 'worker-1'), setPendingIntent: vi.fn() } });

      controller.performWorkerAction('farm');

      expect(fixtureValue(deps.session.getState().map.tiles['0,0']).improvement === 'farm'
        || fixtureValue(deps.session.getState().map.tiles['0,0']).improvementTurnsLeft > 0).toBe(true);
      expect(deps.renderLoop.setRenderView).toHaveBeenCalled();
      expect(deps.hud.update).toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.any(String), expect.any(String));
    });
  });

  describe('performPreach', () => {
    it('does nothing when the real preach guard rejects the attempt (not a missionary)', () => {
      const { state } = makeFixture('preach-invalid');
      state.cities['test-city'] = makeCity('test-city');
      placeUnit(state, 'warrior', 'warrior-1', { q: 0, r: 0 });
      const { deps, controller } = build(state);

      controller.performPreach('warrior-1', 'test-city');

      expect(deps.selectionController.selectUnit).not.toHaveBeenCalled();
      expect(deps.showNotification).not.toHaveBeenCalled();
    });

    it('commits a real successful conversion, reselects the missionary, and notifies (not consumed)', () => {
      const { state: baseState, civId, templeCity, otherCity } = makeReligionFixture();
      const bus = new EventBus();
      let state = workingStateOf(foundReligion(baseState, civId, templeCity).state);
      // Discover the target city so the real `hasDiscoveredCity` guard passes.
      state = {
        ...state,
        civilizations: {
          ...state.civilizations,
          [civId]: {
            ...fixtureValue(state.civilizations[civId]),
            visibility: { tiles: { [hexKey(fixtureValue(state.cities[otherCity]).position)]: 'visible' } },
          },
        },
      };
      const missionary = createUnit('missionary', civId, fixtureValue(state.cities[otherCity]).position, state.idCounters);
      missionary.chargesRemaining = 2;
      state.units[missionary.id] = missionary;
      owned(state.civilizations, civId).units.push(missionary.id);
      state.currentPlayer = civId;

      const { deps, controller } = build(state, { bus });

      controller.performPreach(missionary.id, otherCity);

      const updated = deps.session.getState();
      expect(updated.cityFaith?.[otherCity]?.religionId).toBe(`religion-${civId}`);
      expect(deps.selectionController.selectUnit).toHaveBeenCalledWith(missionary.id);
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('preached'), 'info');
      expect(deps.setBlockingOverlay).not.toHaveBeenCalled();
    });

    // #787 phase 12 (#794): the blocking overlay is a reference count now, so a
    // second push without a matching pop would leak a phantom blocker. Not
    // reachable via the live UI today (the confirmation panel covers its own
    // trigger and any other missionary's), but matches the existing-panel
    // guard unit-turn-flow.ts's showDeleteUnitConfirmation already uses for
    // the same shared panel/overlay id.
    it('does not push a second blocker if a unit-delete-confirmation panel is already open when the last charge is used', () => {
      const { state: baseState, civId, templeCity, otherCity } = makeReligionFixture();
      const bus = new EventBus();
      let state = workingStateOf(foundReligion(baseState, civId, templeCity).state);
      state = {
        ...state,
        civilizations: {
          ...state.civilizations,
          [civId]: {
            ...fixtureValue(state.civilizations[civId]),
            visibility: { tiles: { [hexKey(fixtureValue(state.cities[otherCity]).position)]: 'visible' } },
          },
        },
      };
      const missionary = createUnit('missionary', civId, fixtureValue(state.cities[otherCity]).position, state.idCounters);
      missionary.chargesRemaining = 1;
      state.units[missionary.id] = missionary;
      owned(state.civilizations, civId).units.push(missionary.id);
      state.currentPlayer = civId;

      const { deps, controller } = build(state, { bus });
      const existingPanel = document.createElement('div');
      existingPanel.id = 'unit-delete-confirmation-panel';
      deps.uiLayer.appendChild(existingPanel);

      controller.performPreach(missionary.id, otherCity);

      expect(deps.selectionController.deselectUnit).toHaveBeenCalledTimes(1);
      expect(deps.setBlockingOverlay).not.toHaveBeenCalled();
      expect(deps.uiLayer.querySelectorAll('#unit-delete-confirmation-panel')).toHaveLength(1);
    });

    it('pops blocking overlay only once if preach acknowledgment confirm/cancel fire twice', () => {
      const { state: baseState, civId, templeCity, otherCity } = makeReligionFixture();
      const bus = new EventBus();
      let state = workingStateOf(foundReligion(baseState, civId, templeCity).state);
      state = {
        ...state,
        civilizations: {
          ...state.civilizations,
          [civId]: {
            ...fixtureValue(state.civilizations[civId]),
            visibility: { tiles: { [hexKey(fixtureValue(state.cities[otherCity]).position)]: 'visible' } },
          },
        },
      };
      const missionary = createUnit('missionary', civId, fixtureValue(state.cities[otherCity]).position, state.idCounters);
      missionary.chargesRemaining = 1;
      state.units[missionary.id] = missionary;
      owned(state.civilizations, civId).units.push(missionary.id);
      state.currentPlayer = civId;

      let capturedConfirm: (() => void) | undefined;
      let capturedCancel: (() => void) | undefined;
      const { deps, controller } = build(state, {
        bus,
        panelViews: {
          ...panelViews,
          unitTurn: {
            ...panelViews.unitTurn,
            unitDeleteConfirmation: (_layer, opts) => {
              capturedConfirm = opts.onConfirm;
              capturedCancel = opts.onCancel;
              return document.createElement('div');
            },
          },
        },
      });

      controller.performPreach(missionary.id, otherCity);
      capturedConfirm!();
      capturedCancel!();

      expect(deps.setBlockingOverlay).toHaveBeenCalledWith('unit-delete-confirmation');
      expect(deps.setBlockingOverlay).toHaveBeenCalledWith(null);
      expect(deps.setBlockingOverlay).toHaveBeenCalledTimes(2);
    });
  });

  describe('ensurePlayerWarState', () => {
    it('declares war bilaterally against a major civ not already at war', () => {
      const { state, aiCivId } = makeFixture('war-state-declare');
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      const { deps, controller } = build(state);

      controller.ensurePlayerWarState(aiCivId);

      const updated = deps.session.getState();
      expect(fixtureValue(updated.civilizations.player).diplomacy.atWarWith).toContain(aiCivId);
      expect(fixtureValue(updated.civilizations[aiCivId]).diplomacy.atWarWith).toContain('player');
    });

    it('does nothing when the two civs are already at war (no duplicate atWarWith entries)', () => {
      const { state, aiCivId } = makeFixture('war-state-already-at-war');
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiCivId];
      ownedDiplomacy(owned(state.civilizations, aiCivId)).atWarWith = ['player'];
      const { deps, controller } = build(state);

      controller.ensurePlayerWarState(aiCivId);

      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).toEqual([aiCivId]);
    });

    it('does nothing for a world-actor target such as barbarians (a city-state gets a real war, below)', () => {
      const { state } = makeFixture('war-state-non-major');
      const { deps, controller } = build(state);

      controller.ensurePlayerWarState('barbarians');

      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).toEqual([]);
    });

    it('declares war on a city-state, so pillaging its land is a real war like attacking its city (#1755)', () => {
      const { state } = makeFixture('war-state-city-state');
      const minorCivId = Object.keys(state.minorCivs)[0]!;
      // A tile beside the city-state's city, held as its own territory.
      const cityPosition = state.cities[state.minorCivs[minorCivId]!.cityId]!.position;
      const farmCoord = { q: cityPosition.q + 1, r: cityPosition.r };
      const farmKey = hexKey(farmCoord);
      owned(state, 'map').tiles[farmKey] = { ...draftOf(state.map.tiles[farmKey]!), terrain: 'plains', owner: minorCivId, improvement: 'farm', improvementTurnsLeft: 0 };
      placeUnit(state, 'warrior', 'pillager', farmCoord);
      const { deps, controller } = build(state);

      expect(applyPillageToState(deps.session.getState(), 'pillager').reason).toBe('not-at-war');
      controller.ensurePlayerWarState(minorCivId);

      expect(isMinorCivAtWar(deps.session.getState(), 'player', minorCivId)).toBe(true);
      expect(applyPillageToState(deps.session.getState(), 'pillager')).toMatchObject({ ok: true, improvementPillaged: 'farm' });
    });

    it('publishes the war declaration to session subscribers, not just the renderer', () => {
      const { state, aiCivId } = makeFixture('war-state-publishes');
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.ensurePlayerWarState(aiCivId);

      // #2466: atomic diplomacy:action command commits war + opportunistic penalty
      // in a single publication before flushing diplomacy:war-declared.
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenLastCalledWith(deps.session.getState());
    });

    it('has already published the declared war (including its relationship penalty) by the time diplomacy:war-declared fires', () => {
      // registerDiplomacyPresentation's real listener for this event reads
      // session.getState() synchronously to pick a notification reason from the
      // post-declareWar relationship score (declareWar applies a -50 relationship
      // hit). This test proves that invariant directly, without needing to wire
      // the full presentation registrar.
      const { state, aiCivId } = makeFixture('war-state-declared-visible-at-emit');
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      const relationshipBefore = fixtureValue(state.civilizations[aiCivId]).diplomacy.relationships['player'] ?? 0;
      const { deps, controller } = build(state);
      let relationshipAtEmitTime: number | undefined;
      let atWarAtEmitTime = false;
      deps.bus.on('diplomacy:war-declared', ({ attackerId, defenderId }) => {
        const emitTimeState = deps.session.getState();
        relationshipAtEmitTime = emitTimeState.civilizations[defenderId]?.diplomacy?.relationships[attackerId];
        atWarAtEmitTime = fixtureValue(emitTimeState.civilizations[attackerId]).diplomacy.atWarWith.includes(defenderId);
      });

      controller.ensurePlayerWarState(aiCivId);

      expect(atWarAtEmitTime).toBe(true);
      expect(relationshipAtEmitTime).toBeLessThanOrEqual(relationshipBefore - 50);
    });
  });

  describe('restAction', () => {
    it.each([true, false])('ignores a stale selection owned by another seat (supported %s)', supported => {
      const { state, aiCivId } = makeFixture('rest-stale-selection');
      placeUnit(state, 'warrior', 'other', { q: 0, r: 0 }, {
        owner: aiCivId, health: 50,
        landSupply: supported ? undefined : { state: 'stable-unsupported', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 },
      });
      const { deps, controller } = build(state, {
        selection: { getSelectedUnitId: vi.fn(() => 'other'), setPendingIntent: vi.fn() },
      });
      controller.restAction();
      expect(deps.session.getState()).toBe(state);
      expect(deps.showNotification).not.toHaveBeenCalled();
      expect(deps.selectionController.deselectUnit).not.toHaveBeenCalled();
    });

    it('does nothing when no unit is selected', () => {
      const { deps, controller } = build(makeFixture('rest-none-selected').state);

      controller.restAction();

      expect(deps.showNotification).not.toHaveBeenCalled();
    });

    it('does nothing when the selected unit is already at full health', () => {
      const { state } = makeFixture('rest-full-health');
      placeUnit(state, 'warrior', 'warrior-1', { q: 0, r: 0 }, { health: 100 });
      const { deps, controller } = build(state, { selection: { getSelectedUnitId: vi.fn(() => 'warrior-1'), setPendingIntent: vi.fn() } });

      controller.restAction();

      expect(deps.showNotification).not.toHaveBeenCalled();
      expect(fixtureValue(deps.session.getState().units['warrior-1']).isResting).toBeFalsy();
    });

    it('rests a real damaged unit, heals via restUnit, deselects, and publishes to subscribers', () => {
      const { state } = makeFixture('rest-damaged');
      placeUnit(state, 'warrior', 'warrior-1', { q: 0, r: 0 }, { health: 50 });
      const { deps, controller } = build(state, { selection: { getSelectedUnitId: vi.fn(() => 'warrior-1'), setPendingIntent: vi.fn() } });
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.restAction();

      expect(fixtureValue(deps.session.getState().units['warrior-1']).isResting).toBe(true);
      expect(deps.selectionController.deselectUnit).toHaveBeenCalledTimes(1);
      expect(deps.renderLoop.setRenderView).toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('heal'), 'info');
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('refuses to rest a wounded unit whose supply denies recovery: no rest flag, no action or movement spent, and the refusal is explained', () => {
      const { state } = makeFixture('rest-unsupported-supply');
      placeUnit(state, 'warrior', 'warrior-1', { q: 0, r: 0 }, {
        health: 50,
        landSupply: { state: 'stable-unsupported', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 },
      });
      const before = state.units['warrior-1'];
      const { deps, controller } = build(state, { selection: { getSelectedUnitId: vi.fn(() => 'warrior-1'), setPendingIntent: vi.fn() } });

      controller.restAction();

      const after = deps.session.getState().units['warrior-1'];
      expect(fixtureValue(after).isResting).toBe(false);
      expect(fixtureValue(after).hasActed).toBe(fixtureValue(before).hasActed);
      expect(fixtureValue(after).movementPointsLeft).toBe(fixtureValue(before).movementPointsLeft);
      expect(deps.selectionController.deselectUnit).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith('Cannot recover while unsupported — restore supply first.', 'warning');
    });
  });

  describe('showEspionageCaptureChoice', () => {
    it('does nothing when the target spy does not exist', () => {
      const { state, aiCivId } = makeFixture('espionage-choice-missing-spy');
      const { deps, controller } = build(state);

      controller.showEspionageCaptureChoice('no-such-spy', aiCivId);

      expect(deps.notifier.choice).not.toHaveBeenCalled();
    });

    it('presents Expel/Execute/Interrogate and expels a real spy to a real capital on Expel', () => {
      const { state, aiCivId } = makeFixture('espionage-choice-expel');
      state.cities['capital-city'] = makeCity('capital-city', { owner: aiCivId });
      owned(state.civilizations, aiCivId).cities = ['capital-city'];
      placeSpy(state, 'player', 'captor-esp-seed'); // ensures espionage.player exists as captor
      placeSpy(state, aiCivId, 'spy-1', { status: 'stationed', unitType: 'spy_scout' });
      const { deps, controller } = build(state);
      const spyExpelled = vi.fn<(...args: [GameEvents['espionage:spy-expelled']]) => void>();
      deps.bus.on('espionage:spy-expelled', spyExpelled);

      controller.showEspionageCaptureChoice('spy-1', aiCivId);

      expect(deps.notifier.choice).toHaveBeenCalledTimes(1);
      const actions = mockedCallArg<Array<{ label: string; onClick: () => void }>>(deps.notifier.choice, 0, 1);
      expect(actions.map(a => a.label)).toEqual([
        expect.stringContaining('Expel'), 'Execute', 'Interrogate (4 turns)',
      ]);

      fixtureValue(actions[0]).onClick();

      const updated = deps.session.getState();
      expect(fixtureValue(updated.espionage![aiCivId]).spies['spy-1']).toBeUndefined();
      const expelledSpy = Object.values(fixtureValue(updated.espionage![aiCivId]).spies).find(spy => spy.name === 'Agent spy-1');
      expect(expelledSpy).toBeDefined();
      expect(fixtureValue(updated.units[expelledSpy!.id]).position).toEqual(state.cities['capital-city'].position);
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('expelled'), 'info');
      expect(spyExpelled).toHaveBeenCalledWith({
        civId: aiCivId,
        spyId: expelledSpy!.id,
        spyName: 'Agent spy-1',
        fromCivId: 'player',
        cooldownTurns: 15,
      });
    });
  });

  // #787 phase 13: the five functions below were "the mutation that runs
  // after the player confirms a preview or dialog" -- executeAttack
  // (combat-preview's Attack button), beginPlayerCityAssault
  // (assault-preview's Attack button / city-capture-panel's Occupy/Raze),
  // executeMinorCivConquest (confirm-war dialog), foundCityAction and
  // executeUpgrade (selected-unit info panel buttons). They stayed
  // main.ts-local through 10b-a..10b-g because they were never in Phase 8's
  // own Files section for SelectionController/MapInteractionController --
  // see the module docblock above. These tests replace
  // tests/main.integration.test.ts's four grep-based describe blocks
  // (`player combat wiring`, `shared city founding wiring`, `shared unit
  // upgrade wiring`, `shared city assault wiring`) with real behavioral
  // coverage.

  describe('executeAttack', () => {
    // `state.gameId` embeds `Date.now()` (see `createGameId`), so two
    // separate `createNewGame()` calls never share a seed even with the
    // same seed string -- build one base state and clone it per variant so
    // gameId/map/unit ids stay identical and only `turn` varies.
    function buildCombatBaseState(seedName: string): WorkingState {
      const state = createNewGame(undefined, seedName, 'small');
      state.currentPlayer = 'player';
      const aiCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      const counters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
      const attacker = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, counters), id: 'attacker-1' };
      const defender = { ...createUnit('warrior', aiCivId, { q: 1, r: 0 }, counters), id: 'defender-1' };
      const playerSurvivalSettler = { ...createUnit('settler', 'player', { q: 0, r: 1 }, counters), id: 'player-survival-settler', hasActed: true, movementPointsLeft: 0 };
      const aiSurvivalSettler = { ...createUnit('settler', aiCivId, { q: 2, r: 1 }, counters), id: 'ai-survival-settler', hasActed: true, movementPointsLeft: 0 };
      state.units = {
        [attacker.id]: attacker,
        [defender.id]: defender,
        [playerSurvivalSettler.id]: playerSurvivalSettler,
        [aiSurvivalSettler.id]: aiSurvivalSettler,
      };
      owned(state.civilizations, 'player').units = [attacker.id, playerSurvivalSettler.id];
      owned(state.civilizations, aiCivId).units = [defender.id, aiSurvivalSettler.id];
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiCivId];
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(defender.position)] = 'visible';
      return state;
    }

    function runCombat(baseState: GameState, turn: number) {
      const state = workingStateOf(baseState);
      state.turn = turn;
      const { deps, controller } = build(state);
      controller.executeAttack('attacker-1', hexKey(state.units['defender-1']!.position));
      return { deps, controller, state };
    }

    function combatOutcome(run: ReturnType<typeof runCombat>): string {
      const finalState = run.deps.session.getState();
      return JSON.stringify({
        attacker: finalState.units['attacker-1']?.health ?? 'dead',
        defender: finalState.units['defender-1']?.health ?? 'dead',
      });
    }

    it('executes the granted Seize attack — the execution-layer gate honours the per-turn grant (#1807)', () => {
      const base = buildCombatBaseState('seize-granted-execute');
      const state = workingStateOf(base);
      state.turn = 5;
      // The #1807 grant model: the unit stays acted, with one granted movement point
      // gated by the marker. The highlight layer offers the target; the executor's
      // defense-in-depth gate must accept what the highlight offered.
      state.units['attacker-1'] = {
        ...state.units['attacker-1']!,
        hasActed: true,
        movementPointsLeft: 1,
        seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: state.turn },
      };
      const before = JSON.stringify({
        attacker: state.units['attacker-1']!.health,
        defender: state.units['defender-1']!.health,
      });
      const { deps, controller } = build(state);
      controller.executeAttack('attacker-1', hexKey(state.units['defender-1']!.position));

      const finalState = deps.session.getState();
      const after = JSON.stringify({
        attacker: finalState.units['attacker-1']?.health ?? 'dead',
        defender: finalState.units['defender-1']?.health ?? 'dead',
      });
      expect(after).not.toEqual(before);
    });

    it('refuses the attack when the grant was spent repositioning — one budget, one spend (#1807)', () => {
      const base = buildCombatBaseState('seize-grant-spent-refusal');
      const state = workingStateOf(base);
      state.turn = 5;
      state.units['attacker-1'] = {
        ...state.units['attacker-1']!,
        hasActed: true,
        movementPointsLeft: 1,
        seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: state.turn, spent: true },
      };
      const { deps, controller } = build(state);
      controller.executeAttack('attacker-1', hexKey(state.units['defender-1']!.position));

      expect(deps.session.getState().units['defender-1']!.health).toBe(state.units['defender-1']!.health);
      expect(deps.session.getState().units['attacker-1']!.health).toBe(state.units['attacker-1']!.health);
      expect(deps.showNotification).toHaveBeenCalledWith('That target is no longer attackable.', 'warning');
    });

    it('derives the combat seed from game id, turn, and unit pair', () => {
      const base = buildCombatBaseState('combat-seed-determinism');
      const runA = runCombat(base, 5);
      const runB = runCombat(base, 5);

      // Identical gameId/map (cloned from the same base state), turn, and
      // unit pair -> identical seed -> identical outcome.
      expect(combatOutcome(runB)).toEqual(combatOutcome(runA));

      // Sweeping the turn number -- the seed's other real input besides
      // gameId/unit ids -- must produce at least one different outcome,
      // proving the seed genuinely depends on turn rather than being
      // effectively constant for this unit pair.
      const outcomes = new Set([combatOutcome(runA)]);
      for (let turn = 1; turn <= 12; turn++) {
        outcomes.add(combatOutcome(runCombat(base, turn)));
      }
      expect(outcomes.size).toBeGreaterThan(1);
    });

    it('takes a coastal city after an embarked attack clears its last defender (parity with the AI capture path)', () => {
      const { state, aiCivId } = makeFixture('amphibious-garrison-capture');
      const counters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
      state.units = {};
      state.cities = {};
      owned(state, 'map').tiles['0,0'] = { ...draftOf(state.map.tiles['0,0']!), terrain: 'coast' };
      owned(state, 'map').tiles['1,0'] = { ...draftOf(state.map.tiles['1,0']!), terrain: 'grassland' };
      state.units['transport-1'] = {
        ...createUnit('transport', 'player', { q: 0, r: 0 }, counters),
        id: 'transport-1',
        cargoUnitIds: ['cargo-1'],
      };
      state.units['cargo-1'] = {
        ...createUnit('swordsman', 'player', { q: 0, r: 0 }, counters),
        id: 'cargo-1',
        transportId: 'transport-1',
      };
      // One hit kills the garrison, leaving the city undefended for this same action.
      state.units['garrison-1'] = {
        ...createUnit('warrior', aiCivId, { q: 1, r: 0 }, counters),
        id: 'garrison-1',
        health: 1,
      };
      state.cities['coastal-city'] = makeCity('coastal-city', {
        owner: aiCivId, position: { q: 1, r: 0 }, population: 0,
      });
      // The player needs a city of its own, or the combat's liveness pass eliminates it and
      // removes the surviving cargo before the follow-on assault can run.
      state.cities['home-city'] = makeCity('home-city', { owner: 'player', position: { q: 0, r: 2 }, population: 1 });
      owned(state.civilizations, 'player').units = ['transport-1', 'cargo-1'];
      owned(state.civilizations, 'player').cities = ['home-city'];
      owned(state.civilizations, aiCivId).units = ['garrison-1'];
      owned(state.civilizations, aiCivId).cities = ['coastal-city'];
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiCivId];
      ownedDiplomacy(owned(state.civilizations, aiCivId)).atWarWith = ['player'];
      owned(owned(state.civilizations, 'player'), 'visibility').tiles['1,0'] = 'visible';
      const { deps, controller } = build(state);

      expect(getEmbarkedAssaultTarget(state, 'cargo-1', { q: 1, r: 0 }, { viewerId: 'player' }))
        .toMatchObject({ ok: true, targetType: 'unit', targetUnitId: 'garrison-1' });
      controller.executeAttack('cargo-1', '1,0');
      const after = deps.session.getState();

      // The garrison died to the embarked attack; the undefended city must now be taken by
      // the follow-on assault, exactly as the AI's executeEmbarkedAttack does.
      expect(after.units['garrison-1']).toBeUndefined();
      expect(after.units['cargo-1']).toBeDefined();
      expect(deps.showNotification).not.toHaveBeenCalledWith('That coastal assault is no longer possible.', 'warning');
      expect(deps.selection.setPendingIntent).toHaveBeenCalled();
      expect(deps.turnFlow.finalizePendingCityCaptureChoice).toHaveBeenCalledWith('raze', undefined);
    });

    it('refreshes the open selected-unit panel from post-combat state before delayed selection', () => {
      const base = buildCombatBaseState('attack-refresh-ordering');
      owned(base.units, 'defender-1').health = 1;
      base.cities = {}; // no city at the target -- exercises the non-capture tail, not the branch below
      const { deps } = runCombat(base, 1);

      expect(deps.selectionController.refreshSelectedUnitAfterCombat).toHaveBeenCalledTimes(1);
      expect(deps.renderLoop.playEffect).toHaveBeenCalledTimes(1);
      // selectNextUnit is wired as the animation's completion callback, not
      // called synchronously -- it must not have run yet.
      expect(deps.selectionController.selectNextUnit).not.toHaveBeenCalled();
      const onComplete = mockedCallArg<() => void>(deps.renderLoop.playEffect, 0, 3);
      onComplete();
      expect(deps.selectionController.selectNextUnit).toHaveBeenCalledTimes(1);
    });

    it('publishes a whole fight (outcome, combat record, follow-on consequences) exactly once, with the final state (#1015)', () => {
      // renderLoop.setGameState recomputes several presentations per call, so a handler that
      // writes six times must not publish six times -- and it must not publish a half-applied
      // fight either. The batch defers to the end; the selection refresh that follows sees it.
      const base = buildCombatBaseState('attack-single-publication');
      owned(base.units, 'defender-1').health = 1;
      base.cities = {};
      const state = workingStateOf(base);
      state.turn = 1;
      const { deps, controller } = build(state);
      const published: GameState[] = [];
      deps.session.subscribe(next => published.push(next));
      let sawPublicationBeforeRefresh = false;
      vi.mocked(deps.selectionController.refreshSelectedUnitAfterCombat).mockImplementation(() => {
        sawPublicationBeforeRefresh = published.length === 1;
      });

      controller.executeAttack('attacker-1', hexKey(state.units['defender-1']!.position));

      expect(published).toHaveLength(1);
      expect(published[0]).toBe(deps.session.getState());
      expect(sawPublicationBeforeRefresh).toBe(true);
    });

    it('announces a confirmed capture kind on combat:resolved, after the unit actually changed hands (#657)', () => {
      const base = buildCombatBaseState('capture-outcome-kind');
      base.units['defender-1'] = { ...base.units['defender-1']!, type: 'worker', health: 1 };
      base.cities = {};
      const state = workingStateOf(base);
      state.turn = 1;
      const { deps, controller } = build(state);
      const events: GameEvents['combat:resolved'][] = [];
      deps.bus.on('combat:resolved', payload => events.push(payload));

      controller.executeAttack('attacker-1', hexKey(state.units['defender-1']!.position));

      expect(events).toHaveLength(1);
      expect(events[0]!.defenderCaptureKind).toBe('civilian');
      // Emitted only after the outcome was applied: the worker now belongs to the player.
      expect(deps.session.getState().units['defender-1']!.owner).toBe('player');
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('captured'), 'success');
    });

    it('includes the surviving defender’s identification in the committed ground exchange', () => {
      const state = buildCombatBaseState('ground-spy-report');
      state.gameId = 'ground-spy-report';
      const defender = owned(state.units, 'defender-1');
      defender.type = 'spy_scout';
      // A wounded attacker, so the fragile scout survives to be identified (#2342).
      owned(state.units, 'attacker-1').health = 30;
      const record = createSpyFromUnit(createEspionageCivState(), defender.id, defender.owner, defender.type, state.gameId);
      state.espionage = { [defender.owner]: setDisguise(record.state, defender.id, 'archer') };
      const { deps, controller } = build(state);
      const events: GameEvents['combat:resolved'][] = [];
      deps.bus.on('combat:resolved', event => events.push(event));
      expect(projectUnitForPlayer(defender, state, 'player')?.type).toBe('archer');

      controller.executeAttack('attacker-1', hexKey(defender.position));

      const survivor = deps.session.getState().units[defender.id]!;
      expect(survivor.owner).toBe(defender.owner);
      expect(survivor.health).toBeLessThan(defender.health);
      expect(events).toEqual([expect.objectContaining({ spyIdentifications: { defenderIdentified: true } })]);
    });

    it('refreshes the open selected-unit panel before returning through the city-capture branch', () => {
      const base = buildCombatBaseState('attack-refresh-city-capture');
      const aiCivId = base.units['defender-1']!.owner;
      owned(base.units, 'defender-1').health = 1;
      base.cities['target-city'] = makeCity('target-city', { owner: aiCivId, position: base.units['defender-1']!.position, population: 3 });
      owned(base.civilizations, aiCivId).cities = ['target-city'];
      const { deps } = runCombat(base, 1);

      expect(deps.selectionController.refreshSelectedUnitAfterCombat).toHaveBeenCalledTimes(1);
      // The city-capture branch returns early -- the bottom combat-flash
      // animation (and its own selectNextUnit wiring) must not also fire.
      expect(deps.renderLoop.playEffect).not.toHaveBeenCalled();
    });
  });

  describe('foundCityAction', () => {
    function setupFoundCity(seedName: string) {
      const state = createNewGame(undefined, seedName, 'small');
      state.currentPlayer = 'player';
      const civ = owned(state.civilizations, 'player');
      const settler = owned(state.units, civ.units.find(id => state.units[id])!);
      settler.id = 'settler-1';
      settler.type = 'settler';
      state.units = { [settler.id]: settler };
      civ.units = [settler.id];
      return { state, settler };
    }

    it('founds a city via foundCityInState with no ad hoc mutations', () => {
      const { state } = setupFoundCity('found-city-happy');
      const { deps, controller } = build(state, { selection: { getSelectedUnitId: vi.fn(() => 'settler-1'), setPendingIntent: vi.fn() } });

      controller.foundCityAction();

      const updated = deps.session.getState();
      const newCity = Object.values(updated.cities).find(c => c.owner === 'player');
      expect(newCity).toBeDefined();
      expect(updated.units['settler-1']).toBeUndefined();
      expect(deps.selectionController.deselectUnit).toHaveBeenCalledTimes(1);
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('founded'), 'success');
      expect(deps.hud.update).toHaveBeenCalled();
    });

    it('warns and does not found a city when blockers exist', () => {
      const { state, settler } = setupFoundCity('found-city-blocked');
      const cityCountBefore = Object.keys(state.cities).length;
      // A city already sits at the settler's exact position -- guarantees a
      // 'too-close' blocker regardless of generated terrain specifics.
      state.cities['blocking-city'] = makeCity('blocking-city', { owner: 'player', position: settler.position });
      owned(state.civilizations, 'player').cities = ['blocking-city'];
      const { deps, controller } = build(state, { selection: { getSelectedUnitId: vi.fn(() => 'settler-1'), setPendingIntent: vi.fn() } });

      controller.foundCityAction();

      expect(deps.session.getState().units['settler-1']).toBeDefined();
      // Only the one city added above -- no new city was founded.
      expect(Object.keys(deps.session.getState().cities)).toHaveLength(cityCountBefore + 1);
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('close'), 'warning');
      expect(deps.selectionController.deselectUnit).not.toHaveBeenCalled();
    });
  });

  describe('executeUpgrade', () => {
    function setupUpgrade(seedName: string) {
      const state = createNewGame(undefined, seedName, 'small');
      state.currentPlayer = 'player';
      const civ = owned(state.civilizations, 'player');
      const source = owned(state.units, civ.units.find(id => state.units[id])!);
      const city = foundCity(civ.id, source.position, state.map, state.idCounters);
      state.cities[city.id] = city;
      civ.cities = [city.id];
      source.id = 'upgrade-unit';
      source.type = 'spy_scout';
      source.health = 41;
      state.units = { [source.id]: source };
      civ.units = [source.id];
      owned(civ, 'techState').completed = ['espionage-scouting', 'espionage-informants'];
      civ.gold = 100;
      return { state };
    }

    it('delegates a legal upgrade to the canonical whole-state mutation and commits it', () => {
      const { state } = setupUpgrade('upgrade-happy');
      const { deps, controller } = build(state);
      const goldBefore = fixtureValue(deps.session.getState().civilizations.player).gold;

      const result = controller.executeUpgrade('upgrade-unit', 'spy_informant');

      expect(result).toBe(true);
      const updated = deps.session.getState();
      expect(fixtureValue(updated.units['upgrade-unit']).type).toBe('spy_informant');
      // Proves the real cost was deducted by applyUnitUpgradeToState itself --
      // not an ad hoc gold mutation living in the controller.
      expect(fixtureValue(updated.civilizations.player).gold).toBeLessThan(goldBefore);
    });

    it('returns false and does not commit when the upgrade is not legal', () => {
      const { state } = setupUpgrade('upgrade-illegal');
      owned(owned(state.civilizations, 'player'), 'techState').completed = []; // revoke the required tech
      const { deps, controller } = build(state);

      const result = controller.executeUpgrade('upgrade-unit', 'spy_informant');

      expect(result).toBe(false);
      expect(fixtureValue(deps.session.getState().units['upgrade-unit']).type).toBe('spy_scout');
    });
  });

  describe('executeMinorCivConquest', () => {
    it('does not resolve minor-civilization conquest after failed movement', () => {
      const { state } = makeFixture('minor-civ-conquest-failed-move');
      const mcId = Object.keys(state.minorCivs)[0]!;
      const { deps, controller } = build(state, {
        selectionController: {
          selectUnit: vi.fn(), deselectUnit: vi.fn(), selectNextUnit: vi.fn(), scheduleSelectNextUnit: vi.fn(), refreshCurrentPlayerVisibility: vi.fn(),
          refreshSelectedUnitAfterCombat: vi.fn(),
          executeAnimatedUnitMove: vi.fn(() => fakeFailedMove('blocked')),
        },
      });

      controller.executeMinorCivConquest('attacker-1', { q: 0, r: 0 }, mcId, fixtureValue(state.minorCivs[mcId]).cityId);

      expect(fixtureValue(deps.session.getState().minorCivs[mcId]).isDestroyed).toBe(false);
      expect(deps.showNotification).not.toHaveBeenCalled();
      expect(deps.hud.update).not.toHaveBeenCalled();
    });

    it('conquers the minor civ, transfers its city, publishes once, and clears the mover\'s movement points', () => {
      const { state } = makeFixture('minor-civ-conquest-success');
      const mcId = Object.keys(state.minorCivs)[0]!;
      const cityId = fixtureValue(state.minorCivs[mcId]).cityId;
      placeUnit(state, 'warrior', 'attacker-1', { q: 0, r: 0 });
      // #999: real callers only ever reach executeMinorCivConquest after the tap-intent
      // dispatch's own war check (map-interaction-controller.ts's 'confirm-war-minor-civ' /
      // 'assault-minor-civ' cases) -- conquestMinorCiv itself now enforces this too.
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [mcId];
      const { deps, controller } = build(state);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      controller.executeMinorCivConquest('attacker-1', { q: 0, r: 0 }, mcId, cityId);

      const updated = deps.session.getState();
      expect(fixtureValue(updated.minorCivs[mcId]).isDestroyed).toBe(true);
      expect(updated.cities[cityId]?.owner).toBe('player');
      expect(updated.units['attacker-1']?.movementPointsLeft).toBe(0);
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('conquered'), 'success');
      expect(deps.hud.update).toHaveBeenCalled();
      // #1199: the move now publishes its own state (transient write-back is
      // not a publication), then the conquest commits the ownership change.
      expect(listener).toHaveBeenCalledTimes(2);
      expect(deps.session.getState().units['attacker-1']?.movementPointsLeft).toBe(0);
    });
  });

  describe('beginPlayerCityAssault', () => {
    // #966: a Catapult CAN capture now (canUnitOccupyCity dropped its siege/bombard
    // exclusion), so this uses a strength-0 non-combatant -- still the canonical
    // "cannot occupy" case, and one that cannot become capturable later.
    it('returns resolved immediately when the surviving attacker cannot occupy a city', () => {
      const { state, aiCivId } = makeFixture('assault-cannot-occupy');
      placeUnit(state, 'settler', 'attacker-1', { q: 0, r: 0 });
      state.cities['target-city'] = makeCity('target-city', { owner: aiCivId, position: { q: 1, r: 0 }, population: 3 });
      owned(state.civilizations, aiCivId).cities = ['target-city'];
      const { deps, controller } = build(state);

      const result = controller.beginPlayerCityAssault('attacker-1', 'target-city');

      expect(result).toBe('resolved');
      expect(deps.turnFlow.finalizePendingCityCaptureChoice).not.toHaveBeenCalled();
      // The short-circuit happens before ensurePlayerWarState -- no war declared.
      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).not.toContain(aiCivId);
      expect(fixtureValue(deps.session.getState().cities['target-city']).owner).toBe(aiCivId);
    });

    it('routes the fast-path raze through the shared TurnFlow emitter when the city has no population to prompt for', () => {
      const { state, aiCivId } = makeFixture('assault-fast-raze');
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      placeUnit(state, 'warrior', 'attacker-1', { q: 0, r: 0 });
      state.cities['target-city'] = makeCity('target-city', { owner: aiCivId, position: { q: 1, r: 0 }, population: 0 });
      owned(state.civilizations, aiCivId).cities = ['target-city'];
      const { deps, controller } = build(state);

      const result = controller.beginPlayerCityAssault('attacker-1', 'target-city');

      expect(result).toBe('resolved');
      // ensurePlayerWarState now runs as a same-file sibling call rather than
      // an injected dep -- proves that wiring survived the move.
      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).toContain(aiCivId);
      expect(deps.turnFlow.finalizePendingCityCaptureChoice).toHaveBeenCalledWith('raze', undefined);
    });
  });

  // #845: an undefended barbarian camp previously could not be assaulted at all -- a unit
  // could only destroy one by first killing a garrisoning unit. This is the new one-step
  // destroy action for the undefended case.
  describe('beginPlayerCampAssault', () => {
    it('destroys an adjacent undefended camp, awards gold, and consumes the unit action', () => {
      const { state } = makeFixture('camp-assault-basic');
      placeUnit(state, 'warrior', 'attacker-1', { q: 0, r: 0 }, { movementPointsLeft: 2 });
      state.barbarianCamps['camp-1'] = { id: 'camp-1', position: { q: 1, r: 0 }, strength: 10, spawnCooldown: 3 };
      const goldBefore = fixtureValue(state.civilizations.player).gold;
      const { deps, controller } = build(state);

      controller.beginPlayerCampAssault('attacker-1', 'camp-1');

      const after = deps.session.getState();
      expect(after.barbarianCamps['camp-1']).toBeUndefined();
      expect(fixtureValue(after.civilizations.player).gold).toBe(goldBefore + (15 + 10 * 2));
      expect(after.units['attacker-1']).toMatchObject({ hasActed: true, hasMoved: true, movementPointsLeft: 0 });
      expect(deps.showNotification).toHaveBeenCalledWith('Barbarian camp destroyed! +35 gold', 'success');
      expect(deps.hud.update).toHaveBeenCalled();
    });

    it('includes the bandit lord name in the notification when present', () => {
      const { state } = makeFixture('camp-assault-named');
      placeUnit(state, 'warrior', 'attacker-1', { q: 0, r: 0 }, { movementPointsLeft: 2 });
      state.barbarianCamps['camp-1'] = {
        id: 'camp-1', position: { q: 1, r: 0 }, strength: 10, spawnCooldown: 3,
        resurgent: true, banditLordName: 'Kestrix the Cruel',
      };
      const { deps, controller } = build(state);

      controller.beginPlayerCampAssault('attacker-1', 'camp-1');

      expect(deps.showNotification).toHaveBeenCalledWith("Kestrix the Cruel's camp destroyed! +35 gold", 'success');
    });

    it('refuses to assault a camp the attacker is not adjacent to', () => {
      const { state } = makeFixture('camp-assault-too-far');
      placeUnit(state, 'warrior', 'attacker-1', { q: 0, r: 0 }, { movementPointsLeft: 3 });
      state.barbarianCamps['camp-1'] = { id: 'camp-1', position: { q: 2, r: 0 }, strength: 10, spawnCooldown: 3 };
      const { deps, controller } = build(state);

      controller.beginPlayerCampAssault('attacker-1', 'camp-1');

      expect(deps.session.getState().barbarianCamps['camp-1']).toBeDefined();
      expect(deps.showNotification).toHaveBeenCalledWith('That camp is no longer within reach.', 'warning');
    });

    it('refuses to assault a camp that already has a defender (ordinary combat handles that case)', () => {
      const { state } = makeFixture('camp-assault-defended');
      placeUnit(state, 'warrior', 'attacker-1', { q: 0, r: 0 }, { movementPointsLeft: 2 });
      state.barbarianCamps['camp-1'] = { id: 'camp-1', position: { q: 1, r: 0 }, strength: 10, spawnCooldown: 3 };
      const raider = createUnit('warrior', 'barbarian', { q: 1, r: 0 }, { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });
      state.units[raider.id] = raider;
      const { deps, controller } = build(state);

      controller.beginPlayerCampAssault('attacker-1', 'camp-1');

      expect(deps.session.getState().barbarianCamps['camp-1']).toBeDefined();
      expect(deps.showNotification).toHaveBeenCalledWith('That camp is no longer within reach.', 'warning');
    });

    it('destroys the camp through the granted Seize budget — the direct path honours the grant (#1807)', () => {
      const { state } = makeFixture('camp-assault-seized');
      placeUnit(state, 'warrior', 'attacker-1', { q: 0, r: 0 }, { movementPointsLeft: 1 });
      state.units['attacker-1'] = {
        ...state.units['attacker-1']!,
        hasActed: true,
        movementPointsLeft: 1,
        seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: state.turn },
      };
      state.barbarianCamps['camp-1'] = { id: 'camp-1', position: { q: 1, r: 0 }, strength: 10, spawnCooldown: 3 };
      const goldBefore = fixtureValue(state.civilizations.player).gold;
      const { deps, controller } = build(state);

      controller.beginPlayerCampAssault('attacker-1', 'camp-1');

      const after = deps.session.getState();
      expect(after.barbarianCamps['camp-1']).toBeUndefined();
      expect(fixtureValue(after.civilizations.player).gold).toBe(goldBefore + (15 + 10 * 2));
      expect(deps.showNotification).toHaveBeenCalledWith('Barbarian camp destroyed! +35 gold', 'success');
    });
  });
});

describe('#910 vassal war ownership', () => {
  it('cannot independently declare a war through the player combat controller', () => {
    const { state, aiCivId } = makeFixture('vassal-combat-war');
    ownedDiplomacy(owned(state.civilizations, 'player')).vassalage.overlord = 'other-overlord';
    const { deps, controller } = build(state);
    controller.ensurePlayerWarState(aiCivId);
    expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).toEqual([]);
  });

  it('reads live captor espionage state on interrogation and ignores duplicate spy verdict clicks', () => {
    const { state, aiCivId } = makeFixture('spy-verdict-live-state');
    const captorEsp = createEspionageCivState();
    const ownerEsp = createEspionageCivState();
    ownerEsp.spies['spy-1'] = {
      id: 'spy-1',
      owner: aiCivId,
      name: 'Shadow',
      unitType: 'spy_scout',
      targetCivId: 'player',
      targetCityId: null,
      position: null,
      status: 'captured',
      experience: 0,
      currentMission: null,
      cooldownTurns: 0,
      promotion: undefined,
      promotionAvailable: false,
      feedsFalseIntel: false,
    };
    state.espionage = { player: captorEsp, [aiCivId]: ownerEsp };
    let capturedActions: ReadonlyArray<{ label: string; onClick: () => void }> = [];
    const { deps, controller } = build(state);
    deps.notifier.choice = vi.fn((_msg, actions) => {
      capturedActions = actions;
    });

    controller.showEspionageCaptureChoice('spy-1', aiCivId);
    // Mutate captor's espionage state after dialog opened (e.g., counter-intelligence updated).
    const updatedCaptorEsp = {
      ...deps.session.getState().espionage!.player!,
      counterIntelligence: { c1: 77 },
    };
    deps.session.commit({
      ...deps.session.getState(),
      espionage: {
        ...deps.session.getState().espionage,
        player: updatedCaptorEsp,
      },
    });

    const interrogate = capturedActions.find(action => action.label.startsWith('Interrogate'))!;
    interrogate.onClick();
    // Second click on the same verdict dialog must be ignored.
    interrogate.onClick();

    expect(deps.session.getState().espionage!.player!.counterIntelligence).toEqual({ c1: 77 });
    expect(Object.keys(deps.session.getState().espionage!.player!.activeInterrogations ?? {})).toEqual(['interro-spy-1']);
    expect(deps.showNotification).toHaveBeenCalledTimes(1);
  });

  it('holdSiege does not attach hold-siege automation when bombardment fails', () => {
    const { state, aiCivId } = makeFixture('hold-siege-failed-bombard');
    placeUnit(state, 'catapult', 'siege-1', { q: 0, r: 0 });
    state.cities['far-city'] = makeCity('far-city', { owner: aiCivId, position: { q: 8, r: 0 }, population: 3 });
    owned(state.civilizations, aiCivId).cities = ['far-city'];
    const { deps, controller } = build(state);

    controller.holdSiege('siege-1', 'far-city');

    expect(deps.session.getState().units['siege-1']?.automation).toBeUndefined();
  });

  it('city capture modal ignores duplicate clicks and rejects callbacks after playthrough changes', () => {
    const { state, aiCivId } = makeFixture('capture-choice-single-shot');
    owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
    state.playthroughId = 'pt-1';
    placeUnit(state, 'warrior', 'attacker-1', { q: 0, r: 0 });
    state.cities['target-city'] = makeCity('target-city', { owner: aiCivId, position: { q: 1, r: 0 }, population: 4 });
    owned(state.civilizations, aiCivId).cities = ['target-city'];

    let capturedOccupy: (() => void) | undefined;
    const { deps, controller } = build(state, {
      panelViews: {
        ...panelViews,
        mapEngagements: {
          ...panelViews.mapEngagements,
          cityCapture: (_layer, opts) => {
            capturedOccupy = opts.onOccupy;
            return document.createElement('div');
          },
        },
      },
    });

    expect(controller.beginPlayerCityAssault('attacker-1', 'target-city')).toBe('pending');
    // Stale playthrough click must be ignored.
    deps.session.commit({ ...deps.session.getState(), playthroughId: 'pt-2' });
    capturedOccupy!();
    expect(deps.turnFlow.finalizePendingCityCaptureChoice).not.toHaveBeenCalled();

    // Fresh assault accepts only the first choice and ignores duplicate clicks.
    const { state: state2, aiCivId: ai2 } = makeFixture('capture-choice-single-shot-2');
    owned(state2.civilizations, 'player').knownCivilizations = [ai2];
    state2.playthroughId = 'pt-2';
    placeUnit(state2, 'warrior', 'attacker-2', { q: 0, r: 0 });
    state2.cities['target-city-2'] = makeCity('target-city-2', { owner: ai2, position: { q: 1, r: 0 }, population: 4 });
    owned(state2.civilizations, ai2).cities = ['target-city-2'];
    let liveOccupy: (() => void) | undefined;
    let liveRaze: (() => void) | undefined;
    const second = build(state2, {
      panelViews: {
        ...panelViews,
        mapEngagements: {
          ...panelViews.mapEngagements,
          cityCapture: (_layer, opts) => {
            liveOccupy = opts.onOccupy;
            liveRaze = opts.onRaze;
            return document.createElement('div');
          },
        },
      },
    });
    expect(second.controller.beginPlayerCityAssault('attacker-2', 'target-city-2')).toBe('pending');
    liveOccupy!();
    liveRaze!();
    expect(second.deps.turnFlow.finalizePendingCityCaptureChoice).toHaveBeenCalledTimes(1);
    expect(second.deps.turnFlow.finalizePendingCityCaptureChoice).toHaveBeenCalledWith('occupy', undefined);
  });

  it('combat-flash completion skips selectNextUnit when viewer, turn, or playthrough changed', () => {
    const { state, aiCivId } = makeFixture('combat-flash-stale');
    state.playthroughId = 'pt-1';
    const counters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
    const attacker = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, counters), id: 'attacker-1' };
    const defender = { ...createUnit('warrior', aiCivId, { q: 1, r: 0 }, counters), id: 'defender-1' };
    const pSettler = { ...createUnit('settler', 'player', { q: 0, r: 1 }, counters), id: 'p-settler', hasActed: true, movementPointsLeft: 0 };
    const aiSettler = { ...createUnit('settler', aiCivId, { q: 2, r: 1 }, counters), id: 'ai-settler', hasActed: true, movementPointsLeft: 0 };
    state.units = { [attacker.id]: attacker, [defender.id]: defender, [pSettler.id]: pSettler, [aiSettler.id]: aiSettler };
    owned(state.civilizations, 'player').units = [attacker.id, pSettler.id];
    owned(state.civilizations, aiCivId).units = [defender.id, aiSettler.id];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiCivId];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(defender.position)] = 'visible';

    let flashDone: (() => void) | undefined;
    const { deps, controller } = build(state, {
      renderLoop: {
        camera: { centerOn: vi.fn() },
        setRenderView: vi.fn(),
        playEffect: vi.fn((_effect, _dur, _opts, onDone) => {
          flashDone = onDone;
          return 'fx-1';
        }),
      },
    });

    controller.executeAttack('attacker-1', hexKey(defender.position));
    expect(flashDone).toBeDefined();

    deps.session.commit({ ...deps.session.getState(), playthroughId: 'pt-2' });
    flashDone!();
    expect(deps.selectionController.selectNextUnit).not.toHaveBeenCalled();
  });

  it('ignores a stale espionage capture verdict callback after playthroughId changes', () => {
    const { state, aiCivId } = makeFixture('capture-verdict-stale-pt');
    state.playthroughId = 'pt-1';
    const capturedSpy = {
      id: 'spy-1', owner: aiCivId, name: 'Agent X', unitType: 'spy_scout' as const,
      targetCivId: 'player', targetCityId: null, position: null,
      status: 'captured' as const, experience: 0, currentMission: null,
      cooldownTurns: 0, promotion: undefined, promotionAvailable: false, feedsFalseIntel: false,
    };
    state.espionage = {
      player: createEspionageCivState(),
      [aiCivId]: { ...createEspionageCivState(), spies: { 'spy-1': capturedSpy } },
    };
    let capturedActions: readonly { readonly label: string; readonly onClick: () => void }[] = [];
    const { deps, controller } = build(state, {
      notifier: {
        choice: (_msg, actions) => {
          capturedActions = actions;
        },
      },
    });

    controller.showEspionageCaptureChoice('spy-1', aiCivId);
    expect(capturedActions.length).toBeGreaterThan(0);

    const next = { ...deps.session.getState(), playthroughId: 'pt-2' };
    deps.session.commit(next);
    capturedActions[2]!.onClick(); // Interrogate

    expect(deps.session.getState()).toBe(next);
  });

  it('#2460 (M2.1): executeMinorCivConquest dispatches its entry move through the pure command reducer and records it', () => {
    const { state } = makeFixture('m21-minor-conquest-command');
    const minorEntry = Object.entries(state.minorCivs).find(([, mc]) => !mc.isDestroyed && state.cities[mc.cityId]);
    expect(minorEntry).toBeDefined();
    const [minorCivId, minorCiv] = minorEntry!;
    const minorCity = state.cities[minorCiv.cityId]!;
    // Place an adjacent warrior and ensure minor city is undefended and at war
    const adj = Object.values(state.map.tiles).find(
      t =>
        t.terrain !== 'ocean'
        && t.terrain !== 'coast'
        && t.terrain !== 'mountain'
        && Math.max(
          Math.abs(t.coord.q - minorCity.position.q),
          Math.abs(t.coord.r - minorCity.position.r),
          Math.abs((t.coord.q + t.coord.r) - (minorCity.position.q + minorCity.position.r)),
        ) === 1,
    )!;
    for (const [uid, u] of Object.entries(state.units)) {
      if (hexKey(u.position) === hexKey(minorCity.position) || hexKey(u.position) === hexKey(adj.coord)) {
        delete state.units[uid];
      }
    }
    placeUnit(state, 'warrior', 'm21-conqueror', adj.coord, { movementPointsLeft: 2 });
    const playerCiv = state.civilizations.player!;
    const readyState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: {
          ...playerCiv,
          diplomacy: {
            ...playerCiv.diplomacy,
            atWarWith: [...playerCiv.diplomacy.atWarWith, minorCivId],
          },
        },
      },
    };

    const { deps, controller } = build(readyState);
    const startSeq = deps.session.getState().commandSequence ?? 0;

    controller.executeMinorCivConquest('m21-conqueror', minorCity.position, minorCivId, minorCity.id);

    const recorded = getAcceptedCommandsForSession(deps.session);
    expect(recorded).toHaveLength(2);
    expect(recorded[0]!.command).toMatchObject({
      type: 'unit:move',
      actor: { kind: 'human', civId: 'player' },
      unitId: 'm21-conqueror',
      to: minorCity.position,
      foreignCityEntryId: minorCity.id,
    });
    expect(recorded[0]!.resultingSequence).toBe(startSeq + 1);
    expect(recorded[1]!.command).toMatchObject({
      type: 'unit:action',
      actor: { kind: 'human', civId: 'player' },
      action: { kind: 'conquer-minor-civ', minorCivId, unitId: 'm21-conqueror' },
    });
    expect(recorded[1]!.resultingSequence).toBe(startSeq + 2);
    expect(deps.session.getState().units['m21-conqueror']?.position).toEqual(minorCity.position);
  });
});
