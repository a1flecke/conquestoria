import type { WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { projectUnitForPlayer } from '@/domain/visibility/apparent-units.queries';
import { registerCombatPresentation } from '@/application/presentation/register-combat-presentation';
import { createNotificationDelivery } from '@/application/notification-delivery';
import { makePresentationContext } from '../../helpers/presentation-context';
import { EventBus } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { foundCity } from '@/domain/cities/city-founding.commands';
import type { GameState, Unit, City } from '@/core/types';
import { createGameSession } from '@/application/game-session';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import type { GameSession } from '@/application/ports';
import { createSelectionStore } from '@/application/selection-store';
import { createPanelHost } from '@/application/panel-host';
import type { CeremonyCoordinator } from '@/application/controllers/ceremony-coordinator';
import type { UnitTurnFlow } from '@/application/controllers/unit-turn-flow';
import {
  createSelectionController,
  type SelectionControllerDeps,
  type SelectionControllerRenderer,
} from '@/application/controllers/selection-controller';
import {
  createMapInteractionController,
  type MapInteractionControllerDeps,
  type MapInteractionRenderer,
  type MapInteractionAudio,
} from '@/application/controllers/map-interaction-controller';
import * as airOperations from '@/systems/air-operations-system';
import { AIR_MISSION_FAILURE_MESSAGES } from '@/systems/air-operations-system';
import { createEspionageCivState, createSpyFromUnit, setDisguise } from '@/systems/espionage-system';
import {
  dispatchPlayerBombardCityCommand,
  dispatchPlayerCityProductionCommand,
  dispatchPlayerFoundCityCommand,
  dispatchPlayerMoveCommand,
  dispatchPlayerSelectTechCommand,
  getAcceptedCommandsForSession,
} from '@/application/controllers/command-move-dispatch';
import { dispatchCommand } from '@/engine/commands';
import { freezePublishedState } from '@/kernel/published-state-freeze';
import { canonicalHash } from '@/kernel/canonical-serialization';
import { processTurn } from '@/engine/turn/turn-manager';
import { assertCargoReciprocity } from '../../helpers/save-state-invariants';
import { installKeyboardMapCursor } from '@/adapters/input/keyboard-map-cursor';
import { createModuleBackedSaveRepository } from '../../helpers/module-backed-save-repository';
import { panelViews } from '@/adapters/ui/panel-views';
import { spriteArt } from '../../helpers/sprite-art';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

const idCounters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };

function makeFixture(): WorkingState {
  const state = createNewGame(undefined, 'map-interaction-controller', 'small');
  state.currentPlayer = 'player';
  state.units = {};
  for (const civId of Object.keys(state.civilizations)) {
    owned(state.civilizations, civId).units = [];
  }
  return state;
}

function placePlayerUnit(state: WorkingState, id: string, overrides: Partial<Unit> = {}): Unit {
  const template = createUnit('warrior', 'player', { q: 0, r: 0 }, idCounters);
  state.units[id] = { ...template, id, owner: 'player', position: { q: 0, r: 0 }, ...overrides };
  if (!owned(state.civilizations, 'player').units.includes(id)) owned(state.civilizations, 'player').units.push(id);
  return state.units[id];
}

function placeEnemyUnit(state: WorkingState, id: string, owner: string, overrides: Partial<Unit> = {}): Unit {
  const template = createUnit('warrior', owner, { q: 1, r: 0 }, idCounters);
  state.units[id] = { ...template, id, owner, position: { q: 1, r: 0 }, ...overrides };
  if (state.civilizations[owner] && !state.civilizations[owner].units.includes(id)) {
    owned(state.civilizations, owner).units.push(id);
  }
  return state.units[id];
}

function makeVisible(state: GameState, coord: { q: number; r: number }, kind: 'visible' | 'fog' = 'visible') {
  owned(owned(state.civilizations, 'player'), 'visibility').tiles[`${coord.q},${coord.r}`] = kind;
}

function placeCity(state: WorkingState, id: string, owner: string, coord: { q: number; r: number }): Draft<City> {
  const city = foundCity(owner, coord, state.map, idCounters);
  state.cities[id] = { ...city, id };
  if (!owned(state.civilizations, owner).cities.includes(id)) owned(state.civilizations, owner).cities.push(id);
  makeVisible(state, coord);
  return owned(state.cities, id);
}

function fakeSelectionRenderer(): SelectionControllerRenderer {
  return {
    hasMovingUnit: () => false,
    setSelectedUnitId: vi.fn(),
    setHighlights: vi.fn(),
    clearHighlights: vi.fn(),
    setJourneyPath: vi.fn(),
    setRenderView: vi.fn(),
    animateUnitMove: vi.fn((_unit, _path, onComplete) => onComplete?.()),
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

/** A real SelectionController, backed by fakes only at the renderer/platform boundary. */
function makeRealSelectionController(session: GameSession, selection: ReturnType<typeof createSelectionStore>) {
  const deps: SelectionControllerDeps = {
    focusMap: vi.fn(),
    session,
    audio: { playCue: vi.fn() },
    saves: createModuleBackedSaveRepository(),
    selection,
    renderLoop: fakeSelectionRenderer(),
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
  };
  return createSelectionController(deps);
}

function fakeRenderer(): MapInteractionRenderer {
  return {
    setRenderView: vi.fn(),
    animateUnitAppear: vi.fn(),
    camera: { centerOn: vi.fn() },
  };
}

function fakeAudio(): MapInteractionAudio {
  return {
    playCue: vi.fn(),
    startNaturalWonderMapFocusAmbient: vi.fn().mockResolvedValue(undefined),
    stopNaturalWonderAmbient: vi.fn(),
  };
}

function baseDeps(state: GameState, overrides: Partial<MapInteractionControllerDeps> = {}): {
  deps: MapInteractionControllerDeps;
  session: GameSession;
  selection: ReturnType<typeof createSelectionStore>;
} {
  const session = overrides.session ?? createGameSession(state);
  const selection = overrides.selection ?? createSelectionStore();
  const selectionController = overrides.selectionController ?? makeRealSelectionController(session, selection);
  const deps: MapInteractionControllerDeps = {
    session,
    selection,
    selectionController,
    renderLoop: fakeRenderer(),
    audio: fakeAudio(),
    bus: new EventBus(),
    uiLayer: document.createElement('div'),
    panelViews,
    getElementById: id => document.getElementById(id),
    showNotification: vi.fn(),
    updateHUD: vi.fn(),
    clearUnloadState: vi.fn(),
    currentCiv: () => fixtureValue(session.getState().civilizations[session.getState().currentPlayer]),
    openPirateWaters: vi.fn(),
    openUnitStackPicker: vi.fn(),
    openCityPanelForCity: vi.fn(),
    openWonderAtlas: vi.fn(),
    executeAttack: vi.fn(),
    executeMinorCivConquest: vi.fn(),
    beginPlayerCityAssault: vi.fn(() => 'resolved' as const),
    bombardCity: vi.fn(),
    holdSiege: vi.fn(),
    beginPlayerCampAssault: vi.fn(),
    finalizePendingCityCaptureChoice: vi.fn(),
    ...overrides,
  };
  // Mirrors bootstrap.ts: renderer and HUD are session subscribers (#1015).
  deps.session.subscribe(next => deps.renderLoop.setRenderView(projectMapRenderView(next)));
  deps.session.subscribe(() => deps.updateHUD());
  return { deps, session, selection };
}

describe('MapInteractionController', () => {
  // A completed move schedules a real setTimeout (executeAnimatedUnitMove's
  // settleFocusAfterMove, #1039) that otherwise outlives this file's jsdom
  // environment once Vitest tears it down between files -- the callback then
  // fires against a torn-down `document` and fails an unrelated CI shard with
  // "Vitest caught 1 unhandled error" despite every individual test passing.
  // Fake timers make that schedule deterministic and flush it inside each
  // test's own synchronous lifetime instead. Safe file-wide: nothing else
  // here uses real async/setTimeout/Promise timing.
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  describe('handleHexTap', () => {
    it.each(['paradrop', 'air-assault'] as const)('discards a pending %s after a seat change', kind => {
      const state = makeFixture();
      const city = placeCity(state, 'base', 'player', { q: 0, r: 0 });
      city.buildings.push(kind === 'paradrop' ? 'airfield' : 'helicopter_base');
      placePlayerUnit(state, 'passenger', { type: kind === 'paradrop' ? 'paratrooper' : 'infantry' });
      if (kind === 'air-assault') placePlayerUnit(state, 'heli', { type: 'attack_helicopter', airBase: { kind: 'city', cityId: city.id } });
      const target = { q: 1, r: 0 };
      makeVisible(state, target);
      fixtureValue(owned(state, 'map').tiles['1,0']).terrain = 'grassland';
      const { deps, session, selection } = baseDeps(state);
      selection.setPendingIntent({ kind, unitId: 'passenger' });
      const next = { ...state, currentPlayer: 'ai-1' };
      session.commit(next);
      const committed = session.getState();
      createMapInteractionController(deps).handleHexTap(target);
      expect(session.getState()).toBe(committed);
      expect(selection.getPendingIntent().kind).toBe('none');
      expect(deps.showNotification).not.toHaveBeenCalled();
    });

    it('dispatches deselect on an empty visible hex with nothing selected', () => {
      const state = makeFixture();
      document.body.innerHTML = '<div id="info-panel"></div>';
      makeVisible(state, { q: 5, r: 5 });
      const { deps } = baseDeps(state);
      const controller = createMapInteractionController(deps);

      expect(() => controller.handleHexTap({ q: 5, r: 5 })).not.toThrow();
    });

    it('moves the selected unit onto a reachable tapped hex', () => {
      const state = makeFixture();
      document.body.innerHTML = '<div id="info-panel"></div>';
      placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 } });
      makeVisible(state, { q: 0, r: 0 });
      makeVisible(state, { q: 1, r: 0 });
      const { deps, session, selection } = baseDeps(state);
      const controller = createMapInteractionController(deps);
      deps.selectionController.selectUnit('u1');
      expect(selection.getMovementRange().length).toBeGreaterThan(0);
      const target = selection.getMovementRange()[0]!;

      controller.handleHexTap(target);

      const moved = session.getState().units.u1;
      expect(fixtureValue(moved).position).toEqual(target);
    });

    it('open-city closes other panels, deselects, and opens the tapped city', () => {
      const state = makeFixture();
      document.body.innerHTML = '<div id="info-panel"></div><div id="tech-panel"></div>';
      placeCity(state, 'c1', 'player', { q: 3, r: 3 });
      const { deps } = baseDeps(state);
      const controller = createMapInteractionController(deps);

      controller.handleHexTap({ q: 3, r: 3 });

      expect(deps.openCityPanelForCity).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }));
      expect(document.getElementById('tech-panel')).toBeNull();
    });

    it('blocked-movement shows a notification and does not move the unit', () => {
      const state = makeFixture();
      document.body.innerHTML = '<div id="info-panel"></div>';
      // A unit with zero moves left: any adjacent visible tile is a
      // blocked-movement tap, not a legal move target.
      placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 }, movementPointsLeft: 0 });
      makeVisible(state, { q: 0, r: 0 });
      makeVisible(state, { q: 1, r: 0 });
      const { deps, session } = baseDeps(state);
      const controller = createMapInteractionController(deps);
      deps.selectionController.selectUnit('u1');

      controller.handleHexTap({ q: 1, r: 0 });

      expect(fixtureValue(session.getState().units.u1).position).toEqual({ q: 0, r: 0 });
      expect(deps.showNotification).toHaveBeenCalled();
    });

    it('enemy-unit-info renders the real DOM panel for an enemy at the tapped hex, with no unit selected', () => {
      const state = makeFixture();
      document.body.innerHTML = '<div id="info-panel"></div>';
      placeEnemyUnit(state, 'e1', 'ai-1', { position: { q: 2, r: 2 } });
      makeVisible(state, { q: 2, r: 2 });
      const { deps } = baseDeps(state);
      const controller = createMapInteractionController(deps);

      controller.handleHexTap({ q: 2, r: 2 });

      const panel = document.getElementById('info-panel')!;
      expect(panel.style.display).toBe('block');
      expect(panel.querySelector('#btn-deselect')).not.toBeNull();
    });

    it('combat-preview renders Attack/Cancel buttons, and Cancel deselects', () => {
      const state = makeFixture();
      document.body.innerHTML = '<div id="info-panel"></div>';
      placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 } });
      placeEnemyUnit(state, 'e1', 'ai-1', { position: { q: 1, r: 0 } });
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith.push('ai-1');
      makeVisible(state, { q: 0, r: 0 });
      makeVisible(state, { q: 1, r: 0 });
      const { deps, selection } = baseDeps(state);
      const controller = createMapInteractionController(deps);
      deps.selectionController.selectUnit('u1');
      expect(selection.getAttackRange().length).toBeGreaterThan(0);

      controller.handleHexTap({ q: 1, r: 0 });

      const panel = document.getElementById('info-panel')!;
      const attackBtn = panel.querySelector('#btn-attack-confirm');
      const cancelBtn = panel.querySelector<HTMLButtonElement>('#btn-cancel-attack');
      expect(attackBtn).not.toBeNull();
      expect(cancelBtn).not.toBeNull();
      // #1135: the card leads with a plain outcome headline and expected damage, before any button.
      expect(panel.querySelector('[data-testid="battle-forecast-headline"]')!.textContent)
        .toMatch(/Strong advantage|Advantage|Even fight|Risky|Severe risk/);
      expect(panel.textContent).toMatch(/HP lost|expected to be destroyed/);
      expect(panel.querySelector('details')).not.toBeNull();

      cancelBtn!.click();
      expect(selection.getSelectedUnitId()).toBeNull();
    });

    it.each([false, true])('keeps the disguise in the tapped panel (combat preview %s)', selected => {
      const state = makeFixture();
      document.body.innerHTML = '<div id="info-panel"></div>';
      placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 } });
      const enemy = placeEnemyUnit(state, 'e1', 'ai-1', { type: 'spy_scout', position: { q: 1, r: 0 } });
      const spy = createSpyFromUnit({ ...createEspionageCivState(), maxSpies: 1 }, enemy.id, enemy.owner, 'spy_scout', 'tap');
      state.espionage = { ...state.espionage, [enemy.owner]: setDisguise(spy.state, enemy.id, 'archer') };
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith.push(enemy.owner);
      makeVisible(state, enemy.position);
      const { deps } = baseDeps(state);
      const controller = createMapInteractionController(deps);
      if (selected) deps.selectionController.selectUnit('u1');
      controller.handleHexTap(enemy.position);
      const text = document.getElementById('info-panel')!.textContent;
      expect(text).toContain('Archer');
      expect(text).not.toContain('Scout Agent');
    });

    describe('air strike forecast + confirm (#1213)', () => {
      // `setup` runs before the session exists: its state is frozen once published (#1996).
      function airStrikeFixture(extra: { second?: boolean; setup?: (state: WorkingState) => void } = {}) {
        const state = makeFixture();
        document.body.innerHTML = '<div id="info-panel"></div>';
        placeCity(state, 'home', 'player', { q: 0, r: 0 });
        const bomber = createUnit('bomber', 'player', { q: 0, r: 0 }, idCounters);
        state.units.b1 = { ...bomber, id: 'b1', owner: 'player', position: { q: 0, r: 0 }, airBase: { kind: 'city', cityId: 'home' } };
        owned(state.civilizations, 'player').units.push('b1');
        placeEnemyUnit(state, 'e1', 'ai-1', { position: { q: 2, r: 0 } });
        if (extra.second) placeEnemyUnit(state, 'e2', 'ai-1', { position: { q: 3, r: 0 } });
        ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith.push('ai-1');
        ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith.push('player');
        makeVisible(state, { q: 2, r: 0 });
        if (extra.second) makeVisible(state, { q: 3, r: 0 });
        extra.setup?.(state);
        const harness = baseDeps(state);
        const controller = createMapInteractionController(harness.deps);
        harness.selection.setPendingIntent({ kind: 'air-mission', unitId: 'b1', mission: 'strike' });
        return { state, controller, ...harness };
      }

      it.each(['recon', 'patrol', 'strike'] as const)('clears a stale %s tap without acting for the previous seat', mission => {
        const { controller, session, selection, deps } = airStrikeFixture({ setup(state) {
          owned(state.units, 'b1').type = mission === 'recon' ? 'recon_aircraft' : mission === 'patrol' ? 'maritime_patrol_aircraft' : 'bomber';
        } });
        selection.setPendingIntent({ kind: 'air-mission', unitId: 'b1', mission });
        const next = { ...session.getState(), currentPlayer: 'ai-1' };
        session.commit(next);
        const committed = session.getState();
        controller.handleHexTap({ q: 2, r: 0 });
        expect(session.getState()).toBe(committed);
        expect(selection.getPendingIntent().kind).toBe('none');
        expect(deps.showNotification).not.toHaveBeenCalled();
      });

      it('does not execute an old strike confirmation on a later turn', () => {
        const { controller, session } = airStrikeFixture();
        controller.handleHexTap({ q: 2, r: 0 });
        const next = { ...session.getState(), turn: session.getState().turn + 1 };
        session.commit(next);
        const committed = session.getState();
        document.querySelector<HTMLButtonElement>('#btn-attack-confirm')!.click();
        expect(session.getState()).toBe(committed);
      });

      it('tapping a legal target shows the forecast and does not fly the strike', () => {
        const { controller, session, selection } = airStrikeFixture();
        const before = JSON.stringify(session.getState());

        controller.handleHexTap({ q: 2, r: 0 });

        const panel = document.getElementById('info-panel')!;
        expect(panel.querySelector('[data-testid="battle-forecast-headline"]')).not.toBeNull();
        expect(panel.querySelector('#btn-attack-confirm')!.textContent).toBe('Strike');
        expect(JSON.stringify(session.getState())).toBe(before);
        expect(session.getState().units.b1!.hasActed).toBe(false);
        expect(selection.snapshot().pendingIntent.kind).toBe('air-mission'); // still armed so the player can retarget
      });

      it('Confirm flies the strike exactly once, even on a rapid second tap', () => {
        const { controller, session, selection, deps } = airStrikeFixture();
        controller.handleHexTap({ q: 2, r: 0 });
        const confirm = document.querySelector<HTMLButtonElement>('#btn-attack-confirm')!;
        const strike = vi.spyOn(airOperations, 'resolveAirStrike');

        confirm.click();
        confirm.click();

        // The air-strike transition runs once. (#1199: the following
        // refreshCurrentPlayerVisibility publishes its own commit, so total
        // session commits is no longer a valid "flew once" proxy.)
        expect(strike).toHaveBeenCalledTimes(1);
        expect(session.getState().units.b1!.hasActed).toBe(true);
        expect(selection.snapshot().pendingIntent.kind).toBe('none');
        void deps;
      });

      it('reports the true type of a surviving disguised strike target once, after committing the strike', () => {
        const { controller, session, deps, state, selection } = airStrikeFixture({ setup: draft => {
          draft.gameId = 'air-spy-report';
          const e1 = owned(draft.units, 'e1');
          e1.type = 'spy_scout';
          e1.geneTherapyReady = true;
          placeCity(draft, 'rival-home', e1.owner, { q: 6, r: 0 });
          const spy = createSpyFromUnit(createEspionageCivState(), e1.id, e1.owner, e1.type, draft.gameId);
          draft.espionage = { [e1.owner]: setDisguise(spy.state, e1.id, 'archer') };
          // Exercise legacy saves where a report written before commit would be lost.
          delete draft.notificationLog;
        } });
        const target = state.units.e1!;
        const toast = vi.fn();
        const delivery = createNotificationDelivery({ getState: session.getState, recordBookkeeping: next => session.commit(next), toast, isSuppressed: () => false });
        const ctx = makePresentationContext({ deliver: vi.fn(delivery.deliver) });
        registerCombatPresentation(deps.bus, { ...ctx, session });
        expect(projectUnitForPlayer(target, state, 'player')?.type).toBe('archer');
        const prediction = airOperations.resolveAirStrike(state, 'b1', target.position);
        expect(prediction.ok).toBe(true);
        expect(prediction).not.toHaveProperty('spyIdentification');

        controller.handleHexTap(target.position);
        expect(session.getState().notificationLog).toBeUndefined();
        document.querySelector<HTMLButtonElement>('#btn-cancel-attack')!.click();
        expect(session.getState().units.b1!.hasActed).toBe(false);
        expect(toast).not.toHaveBeenCalled();
        selection.setPendingIntent({ kind: 'air-mission', unitId: 'b1', mission: 'strike' });
        controller.handleHexTap(target.position);
        const confirm = document.querySelector<HTMLButtonElement>('#btn-attack-confirm')!;
        confirm.click();
        confirm.click();

        const after = session.getState();
        expect(after.units.b1!.hasActed).toBe(true);
        expect(after.units.e1!.health).toBeGreaterThan(0);
        expect(after.units.e1!.health).toBeLessThan(target.health);
        expect(after.notificationLog?.player?.map(entry => entry.message)).toEqual([expect.stringContaining('Scout Agent')]);
        expect(toast).toHaveBeenCalledTimes(1);
      });

      it('Cancel mutates nothing and disarms the strike', () => {
        const { controller, session, selection } = airStrikeFixture();
        controller.handleHexTap({ q: 2, r: 0 });
        const before = JSON.stringify(session.getState());

        document.querySelector<HTMLButtonElement>('#btn-cancel-attack')!.click();

        expect(JSON.stringify(session.getState())).toBe(before);
        expect(selection.snapshot().pendingIntent.kind).toBe('none');
      });

      it('tapping a different legal target replaces the forecast', () => {
        const { controller } = airStrikeFixture({ second: true });
        controller.handleHexTap({ q: 2, r: 0 });
        const first = document.getElementById('info-panel')!.textContent;
        controller.handleHexTap({ q: 3, r: 0 });
        expect(document.querySelectorAll('[data-testid="battle-forecast"]').length).toBe(1);
        expect(document.getElementById('info-panel')!.textContent).toContain('Strike');
        expect(first).toContain('Air Strike Preview');
      });

      it('an illegal target is denied with copy and shows no forecast', () => {
        const { controller, deps, session } = airStrikeFixture();
        controller.handleHexTap({ q: 5, r: 5 });
        expect(document.querySelector('[data-testid="battle-forecast"]')).toBeNull();
        expect(deps.showNotification).toHaveBeenCalledWith(AIR_MISSION_FAILURE_MESSAGES['out-of-range'], 'warning');
        expect(session.getState().units.b1!.hasActed).toBe(false);
      });

      it('Confirm revalidates: a target destroyed after the preview is denied and nothing is struck', () => {
        const { controller, session, selection, deps } = airStrikeFixture();
        controller.handleHexTap({ q: 2, r: 0 });
        const live = session.getState();
        const { e1: _gone, ...rest } = live.units;
        session.commit({ ...live, units: rest });
        const commit = vi.spyOn(session, 'commit');

        document.querySelector<HTMLButtonElement>('#btn-attack-confirm')!.click();

        expect(commit).not.toHaveBeenCalled();
        expect(session.getState().units.b1!.hasActed).toBe(false);
        expect(deps.showNotification).toHaveBeenCalledWith(expect.any(String), 'warning');
        expect(selection.snapshot().pendingIntent.kind).toBe('none');
      });

      it('Confirm after the aircraft became spent gives the typed denial, not a strike', () => {
        const { controller, session, deps } = airStrikeFixture();
        controller.handleHexTap({ q: 2, r: 0 });
        const live = session.getState();
        session.commit({ ...live, units: { ...live.units, b1: { ...live.units.b1!, airStrain: 8 } } });
        const commit = vi.spyOn(session, 'commit');

        document.querySelector<HTMLButtonElement>('#btn-attack-confirm')!.click();

        expect(commit).not.toHaveBeenCalled();
        expect(deps.showNotification).toHaveBeenCalledWith(expect.stringMatching(/rest|spent|ready/i), 'warning');
      });

      // #1223: one failure vocabulary. Confirm never invents its own copy.
      it('Confirm after the target vanished explains it with the executor\'s typed copy (#1223)', () => {
        const { controller, session, deps } = airStrikeFixture();
        controller.handleHexTap({ q: 2, r: 0 });
        const live = session.getState();
        const { e1: _gone, ...rest } = live.units;
        session.commit({ ...live, units: rest });

        document.querySelector<HTMLButtonElement>('#btn-attack-confirm')!.click();

        expect(deps.showNotification).toHaveBeenCalledWith(AIR_MISSION_FAILURE_MESSAGES['invalid-strike-target'], 'warning');
      });

      it('Confirm names the typed reason when the canonical strike refuses a forecast that looked fine (#1223)', () => {
        const { controller, session, deps } = airStrikeFixture();
        controller.handleHexTap({ q: 2, r: 0 });
        const live = session.getState();
        vi.spyOn(airOperations, 'resolveAirStrike').mockReturnValueOnce({ ok: false, state: live, reason: 'out-of-range' });
        const commit = vi.spyOn(session, 'commit');

        document.querySelector<HTMLButtonElement>('#btn-attack-confirm')!.click();

        expect(commit).not.toHaveBeenCalled();
        expect(deps.showNotification).toHaveBeenCalledWith(AIR_MISSION_FAILURE_MESSAGES['out-of-range'], 'warning');
      });

      it('a recon or patrol tap refused by the executor shows that reason\'s copy and keeps the mission armed (#1223)', () => {
        const { controller, session, selection, deps } = airStrikeFixture();
        selection.setPendingIntent({ kind: 'air-mission', unitId: 'b1', mission: 'recon' });
        vi.spyOn(airOperations, 'resolveReconMission').mockReturnValueOnce({ ok: false, state: session.getState(), reason: 'already-acted' });

        controller.handleHexTap({ q: 2, r: 0 });

        expect(deps.showNotification).toHaveBeenCalledWith(AIR_MISSION_FAILURE_MESSAGES['already-acted'], 'warning');
        expect(selection.snapshot().pendingIntent.kind).toBe('air-mission');
      });

      it('Confirm after the forecast changed shows the new forecast instead of striking on stale numbers', () => {
        // A sturdy target: one the bomber would destroy either way shows the same numbers when wounded (#2342).
        const { controller, session } = airStrikeFixture({ setup: state => { owned(state.units, 'e1').type = 'tank'; } });
        controller.handleHexTap({ q: 2, r: 0 });
        const live = session.getState();
        session.commit({ ...live, units: { ...live.units, e1: { ...live.units.e1!, health: 20 } } });
        const commit = vi.spyOn(session, 'commit');

        document.querySelector<HTMLButtonElement>('#btn-attack-confirm')!.click();

        expect(commit).not.toHaveBeenCalled();
        expect(session.getState().units.b1!.hasActed).toBe(false);
        expect(document.getElementById('info-panel')!.textContent).toContain('Things changed');
      });

      it('has touch-sized, keyboard-reachable confirm/cancel buttons and a labelled group', () => {
        const { controller } = airStrikeFixture();
        controller.handleHexTap({ q: 2, r: 0 });
        for (const id of ['btn-attack-confirm', 'btn-cancel-attack']) {
          const btn = document.querySelector<HTMLButtonElement>(`#${id}`)!;
          expect(btn.tagName).toBe('BUTTON');
          expect(btn.type).toBe('button');
          expect(btn.style.minHeight).toBe('44px');
        }
        expect(document.querySelector('[data-testid="battle-forecast"]')!.getAttribute('aria-label')).toContain('Air strike preview');
      });
    });

    it('confirming a minor-civ war declaration refreshes the renderer even if the follow-up conquest attempt never does (#787 phase 14)', () => {
      // Regression guard: this case used to call session.setStateWithoutRefresh(war.state)
      // and rely entirely on deps.executeMinorCivConquest to flush the renderer/HUD
      // afterward. player-action-controller.test.ts's "does not resolve
      // minor-civilization conquest after failed movement" proves that path calls
      // neither renderLoop.setGameState nor hud.update when the follow-up move fails
      // -- so a declared war could sit unrefreshed until an unrelated commit happened.
      // Concretely: unit-map-presentation.ts's chooseLead reads atWarWith every
      // render() frame from the renderer's own cached state to pick a foreign unit
      // stack's "lead" sprite (defender-strength order once hostile, plain id sort
      // otherwise) -- the city just tapped to declare this war is on-screen right now
      // and typically has a garrison stack that needs this refresh immediately.
      const state = makeFixture();
      document.body.innerHTML = '<div id="info-panel"></div>';
      const mcId = Object.keys(state.minorCivs)[0]!;
      const cityId = fixtureValue(state.minorCivs[mcId]).cityId;
      state.cities[cityId] = { ...fixtureValue(state.cities[cityId]), position: { q: 1, r: 0 } };
      placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 } });
      placePlayerUnit(state, 'player-settler', { type: 'settler', position: { q: 0, r: 1 } });
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = fixtureValue(state.civilizations.player).diplomacy.atWarWith.filter(id => id !== mcId);
      makeVisible(state, { q: 0, r: 0 });
      makeVisible(state, { q: 1, r: 0 });
      // Simulate the follow-up move failing silently, same as the real
      // executeMinorCivConquest does on a blocked/failed move: it just returns.
      const { deps, session } = baseDeps(state, { executeMinorCivConquest: vi.fn() });
      const controller = createMapInteractionController(deps);
      deps.selectionController.selectUnit('u1');

      controller.handleHexTap({ q: 1, r: 0 });

      const confirmBtn = Array.from(deps.uiLayer.querySelectorAll('button')).find(b => b.textContent === 'Continue');
      expect(confirmBtn).toBeDefined();
      vi.mocked(deps.renderLoop.setRenderView).mockClear();

      confirmBtn!.click();

      expect(fixtureValue(session.getState().civilizations.player).diplomacy.atWarWith).toContain(mcId);
      expect(deps.renderLoop.setRenderView).toHaveBeenCalled();
      const pushedView = vi.mocked(deps.renderLoop.setRenderView).mock.calls.at(-1)![0];
      expect(pushedView.kind).toBe('map');
      if (pushedView.kind === 'map') {
        expect(pushedView.playerView.knownMinorCivs[mcId]?.atWar).toBe(true);
      }
    });

    it('tapping an adjacent friendly transport boards the selected land unit and selects the transport (#1941)', () => {
      const state = makeFixture();
      document.body.innerHTML = '<div id="info-panel"></div>';
      owned(state, 'map').tiles['0,0'] = { ...draftOf(fixtureValue(state.map.tiles['0,0'])), terrain: 'grassland', owner: 'player' };
      owned(state, 'map').tiles['1,0'] = { ...draftOf(fixtureValue(state.map.tiles['1,0'])), terrain: 'coast', owner: null };
      placePlayerUnit(state, 'warrior-1', { type: 'warrior', position: { q: 0, r: 0 }, movementPointsLeft: 2 });
      placePlayerUnit(state, 'ship-1', { type: 'transport', position: { q: 1, r: 0 }, movementPointsLeft: 3 });
      makeVisible(state, { q: 0, r: 0 });
      makeVisible(state, { q: 1, r: 0 });

      const { deps, session, selection } = baseDeps(state);
      const controller = createMapInteractionController(deps);
      deps.selectionController.selectUnit('warrior-1');

      controller.handleHexTap({ q: 1, r: 0 });

      expect(session.getState().units['warrior-1']?.transportId).toBe('ship-1');
      expect(session.getState().units['ship-1']?.cargoUnitIds).toContain('warrior-1');
      expect(selection.getSelectedUnitId()).toBe('ship-1');
    });
  });

  describe('handleHexLongPress', () => {
    it('shows a notification and never opens a panel for unexplored territory', () => {
      const state = makeFixture();
      document.body.innerHTML = '<div id="ui-layer"></div>';
      const { deps } = baseDeps(state, { uiLayer: document.getElementById('ui-layer')! });
      const controller = createMapInteractionController(deps);

      controller.handleHexLongPress({ q: 9, r: 9 });

      expect(deps.showNotification).toHaveBeenCalledWith('Unexplored territory');
      expect(document.getElementById('territory-inspection-panel')).toBeNull();
    });

    it('opens the territory inspection panel for fogged territory', () => {
      const state = makeFixture();
      const uiLayer = document.createElement('div');
      document.body.appendChild(uiLayer);
      makeVisible(state, { q: 4, r: 4 }, 'fog');
      const { deps } = baseDeps(state, { uiLayer });
      const controller = createMapInteractionController(deps);

      controller.handleHexLongPress({ q: 4, r: 4 });

      expect(uiLayer.querySelector('#territory-inspection-panel')).not.toBeNull();
    });

    it('opens the territory inspection panel for visible empty territory', () => {
      const state = makeFixture();
      const uiLayer = document.createElement('div');
      document.body.appendChild(uiLayer);
      makeVisible(state, { q: 4, r: 4 });
      const { deps } = baseDeps(state, { uiLayer });
      const controller = createMapInteractionController(deps);

      controller.handleHexLongPress({ q: 4, r: 4 });

      expect(uiLayer.querySelector('#territory-inspection-panel')).not.toBeNull();
    });

    it('selects the unit and opens its context menu on a friendly unit hex, without opening territory inspection', () => {
      const state = makeFixture();
      document.body.innerHTML = '<div id="info-panel"></div><div id="ui-layer"></div>';
      placePlayerUnit(state, 'u1', { position: { q: 2, r: 2 } });
      makeVisible(state, { q: 2, r: 2 });
      const { deps, selection } = baseDeps(state, { uiLayer: document.getElementById('ui-layer')! });
      const controller = createMapInteractionController(deps);

      controller.handleHexLongPress({ q: 2, r: 2 });

      expect(selection.getSelectedUnitId()).toBe('u1');
      expect(document.getElementById('territory-inspection-panel')).toBeNull();
    });

    it('closes an already-open territory inspection panel before selecting a friendly unit', () => {
      const state = makeFixture();
      const uiLayer = document.createElement('div');
      document.body.appendChild(uiLayer);
      const infoPanel = document.createElement('div');
      infoPanel.id = 'info-panel';
      document.body.appendChild(infoPanel);
      placePlayerUnit(state, 'u1', { position: { q: 2, r: 2 } });
      makeVisible(state, { q: 2, r: 2 });
      makeVisible(state, { q: 8, r: 8 }, 'fog');
      const { deps } = baseDeps(state, { uiLayer });
      const controller = createMapInteractionController(deps);
      controller.handleHexLongPress({ q: 8, r: 8 });
      expect(uiLayer.querySelector('#territory-inspection-panel')).not.toBeNull();

      controller.handleHexLongPress({ q: 2, r: 2 });

      expect(uiLayer.querySelector('#territory-inspection-panel')).toBeNull();
    });

    it('stops natural-wonder ambient audio when re-inspecting a plain tile or when the inspection panel is removed externally', async () => {
      const state = makeFixture();
      const uiLayer = document.createElement('div');
      document.body.appendChild(uiLayer);
      const wonderCoord = { q: 4, r: 4 };
      const plainCoord = { q: 5, r: 5 };
      owned(state, 'map').tiles[hexKey(wonderCoord)] = {
        ...draftOf(fixtureValue(state.map.tiles[hexKey(wonderCoord)])),
        terrain: 'mountain',
        wonder: 'great_volcano',
      };
      owned(state, 'map').tiles[hexKey(plainCoord)] = {
        ...draftOf(fixtureValue(state.map.tiles[hexKey(plainCoord)])),
        terrain: 'grassland',
        wonder: null,
      };
      state.wonderDiscoverers = { ...state.wonderDiscoverers, great_volcano: ['player'] };
      makeVisible(state, wonderCoord);
      makeVisible(state, plainCoord);
      const { deps } = baseDeps(state, { uiLayer });
      const controller = createMapInteractionController(deps);

      // 1. Inspect Natural Wonder -> starts ambient audio; inspect plain tile -> stops ambient audio.
      controller.handleHexLongPress(wonderCoord);
      expect(deps.audio.startNaturalWonderMapFocusAmbient).toHaveBeenCalledWith('great_volcano');
      expect(deps.audio.stopNaturalWonderAmbient).not.toHaveBeenCalled();

      controller.handleHexLongPress(plainCoord);
      expect(deps.audio.stopNaturalWonderAmbient).toHaveBeenCalledTimes(1);
      expect(deps.audio.stopNaturalWonderAmbient).toHaveBeenCalledWith('panel-closed');

      // 2. Inspect Natural Wonder again, then remove panel externally (simulating Escape / router close).
      vi.mocked(deps.audio.stopNaturalWonderAmbient).mockClear();
      controller.handleHexLongPress(wonderCoord);
      const panel = uiLayer.querySelector('#territory-inspection-panel');
      expect(panel).not.toBeNull();
      panel!.remove();
      await Promise.resolve();

      expect(deps.audio.stopNaturalWonderAmbient).toHaveBeenCalledTimes(1);
      expect(deps.audio.stopNaturalWonderAmbient).toHaveBeenCalledWith('panel-closed');
      uiLayer.remove();
    });

    it('ignores a stale inspection panel close callback after a newer inspection panel opens', () => {
      const state = makeFixture();
      const uiLayer = document.createElement('div');
      document.body.appendChild(uiLayer);
      const firstCoord = { q: 4, r: 4 };
      const wonderCoord = { q: 5, r: 5 };
      owned(state, 'map').tiles[hexKey(wonderCoord)] = {
        ...draftOf(fixtureValue(state.map.tiles[hexKey(wonderCoord)])),
        terrain: 'mountain',
        wonder: 'great_volcano',
      };
      state.wonderDiscoverers = { ...state.wonderDiscoverers, great_volcano: ['player'] };
      makeVisible(state, firstCoord);
      makeVisible(state, wonderCoord);

      const capturedCloses: Array<() => void> = [];
      const { deps } = baseDeps(state, {
        uiLayer,
        panelViews: {
          ...panelViews,
          mapEngagements: {
            ...panelViews.mapEngagements,
            territoryInspection: (_s, _c, _v, onClose) => {
              if (onClose) capturedCloses.push(onClose);
              const el = document.createElement('div');
              el.id = 'territory-inspection-panel';
              return el;
            },
          },
        },
      });
      const controller = createMapInteractionController(deps);

      controller.handleHexLongPress(firstCoord);
      controller.handleHexLongPress(wonderCoord);
      vi.mocked(deps.audio.stopNaturalWonderAmbient).mockClear();

      capturedCloses[0]!();

      expect(uiLayer.querySelector('#territory-inspection-panel')).not.toBeNull();
      expect(deps.audio.stopNaturalWonderAmbient).not.toHaveBeenCalled();
      uiLayer.remove();
    });
  });

  describe('Last Stand targeting announces the command (#889)', () => {
    function lastStandFixture(withNeighbour: boolean) {
      const state = makeFixture();
      document.body.innerHTML = '<div id="info-panel"></div>';
      state.units['gen-1'] = {
        ...createUnit('great_general', 'player', { q: 0, r: 0 }, idCounters),
        id: 'gen-1', owner: 'player', position: { q: 0, r: 0 }, generalDefinitionId: 'gen_hannibal',
      };
      owned(state.civilizations, 'player').units.push('gen-1');
      if (withNeighbour) placePlayerUnit(state, 'u1', { position: { q: 1, r: 0 } });
      makeVisible(state, { q: 0, r: 0 });
      makeVisible(state, { q: 1, r: 0 });
      const harness = baseDeps(state);
      const moments: unknown[] = [];
      harness.deps.bus.on('general:command-used', ({ moment }) => { moments.push(moment); });
      const controller = createMapInteractionController(harness.deps);
      harness.selection.setPendingIntent({ kind: 'last-stand-target', unitId: 'gen-1', range: [{ q: 0, r: 0 }, { q: 1, r: 0 }] });
      return { ...harness, controller, moments };
    }
    const confirmButton = (layer: HTMLElement) =>
      Array.from(layer.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === 'Confirm');

    it('rejects Last Stand confirmation after a seat change', () => {
      const { controller, deps, session, moments } = lastStandFixture(true);
      controller.handleHexTap({ q: 1, r: 0 });
      const next = { ...session.getState(), currentPlayer: 'ai-1' };
      session.commit(next);
      const committed = session.getState();
      confirmButton(deps.uiLayer)!.click();
      expect(session.getState()).toBe(committed);
      expect(moments).toHaveLength(0);
    });

    it('confirming commits the hold and announces one Last Stand moment after the state is published', () => {
      const { controller, deps, session, moments } = lastStandFixture(true);
      controller.handleHexTap({ q: 1, r: 0 });
      expect(moments).toHaveLength(0); // targeting a hex only previews

      confirmButton(deps.uiLayer)!.click();
      expect(session.getState().units.u1!.lastStandHold).toBeDefined();
      expect(moments).toHaveLength(1);
      expect(moments[0]).toMatchObject({ kind: 'last-stand', civId: 'player', generalUnitId: 'gen-1', affectedCount: 1 });
    });

    it('a target with no units to hold announces nothing and spends nothing', () => {
      const { controller, deps, session, moments } = lastStandFixture(false);
      controller.handleHexTap({ q: 1, r: 0 });
      confirmButton(deps.uiLayer)?.click();
      expect(moments).toHaveLength(0);
      expect(session.getState().units['gen-1']!.generalCommandChargesUsed).toBeUndefined();
    });
  });

  describe('map engagement confirmation single-shot guards', () => {
    it('ignores duplicate confirm clicks on busy-worker movement confirmation', async () => {
      const { confirmBusyWorkerTap } = await import('@/application/controllers/map-engagements');
      const state = makeFixture();
      placePlayerUnit(state, 'w1', {
        type: 'worker',
        position: { q: 0, r: 0 },
        workerTask: { action: 'build_road', coord: { q: 0, r: 0 } },
      });
      const harness = baseDeps(state);
      const executeMoveSpy = vi.spyOn(harness.deps.selectionController, 'executeAnimatedUnitMove');
      let capturedConfirm: (() => void) | undefined;
      const deps = {
        ...harness.deps,
        panelViews: {
          ...harness.deps.panelViews,
          mapEngagements: {
            ...harness.deps.panelViews.mapEngagements,
            workerTaskWarning: (_layer: HTMLElement, opts: { onConfirm: () => void }) => {
              capturedConfirm = opts.onConfirm;
              return document.createElement('div');
            },
          },
        },
      };

      confirmBusyWorkerTap(deps, { unitId: 'w1', coord: { q: 1, r: 0 } });
      capturedConfirm!();
      capturedConfirm!();

      expect(executeMoveSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects Last Stand confirmation after a playthrough change and ignores duplicate confirm clicks', () => {
      const state = makeFixture();
      state.playthroughId = 'pt-1';
      document.body.innerHTML = '<div id="info-panel"></div>';
      state.units['gen-1'] = {
        ...createUnit('great_general', 'player', { q: 0, r: 0 }, idCounters),
        id: 'gen-1', owner: 'player', position: { q: 0, r: 0 }, generalDefinitionId: 'gen_hannibal',
      };
      owned(state.civilizations, 'player').units.push('gen-1');
      placePlayerUnit(state, 'u1', { position: { q: 1, r: 0 } });
      makeVisible(state, { q: 0, r: 0 });
      makeVisible(state, { q: 1, r: 0 });
      const harness = baseDeps(state);
      const moments: unknown[] = [];
      harness.deps.bus.on('general:command-used', ({ moment }) => { moments.push(moment); });
      const controller = createMapInteractionController(harness.deps);
      const findConfirm = () =>
        Array.from(harness.deps.uiLayer.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === 'Confirm')!;
      harness.selection.setPendingIntent({ kind: 'last-stand-target', unitId: 'gen-1', range: [{ q: 0, r: 0 }, { q: 1, r: 0 }] });

      controller.handleHexTap({ q: 1, r: 0 });
      const staleConfirm = findConfirm();
      harness.session.commit({ ...harness.session.getState(), playthroughId: 'pt-2' });
      staleConfirm.click();
      expect(moments).toHaveLength(0);

      // Fresh tap in the new playthrough accepts once and ignores duplicate confirm clicks.
      harness.selection.setPendingIntent({ kind: 'last-stand-target', unitId: 'gen-1', range: [{ q: 0, r: 0 }, { q: 1, r: 0 }] });
      controller.handleHexTap({ q: 1, r: 0 });
      const liveConfirm = findConfirm();
      liveConfirm.click();
      liveConfirm.click();
      expect(moments).toHaveLength(1);
    });

    it('ignores battle forecast Attack confirmation after turn or playthrough changes', async () => {
      const { showCombatPreview } = await import('@/application/controllers/map-previews');
      const state = makeFixture();
      state.playthroughId = 'pt-1';
      document.body.innerHTML = '<div id="info-panel"></div>';
      const aiCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      placePlayerUnit(state, 'u1', { position: { q: 0, r: 0 } });
      const defender = { ...createUnit('warrior', aiCivId, { q: 1, r: 0 }, idCounters), id: 'enemy-1' };
      state.units[defender.id] = defender;
      owned(state.civilizations, aiCivId).units.push(defender.id);
      makeVisible(state, { q: 1, r: 0 });

      let capturedAttack: (() => void) | undefined;
      const harness = baseDeps(state, {
        panelViews: {
          ...panelViews,
          mapPreviews: {
            ...panelViews.mapPreviews,
            battleForecast: (_panel, _input, callbacks) => {
              capturedAttack = callbacks.onAttack;
            },
          },
        },
      });
      harness.selection.setSelectedUnitId('u1');
      showCombatPreview(harness.deps, { attackerId: 'u1', defenderId: 'enemy-1' }, hexKey({ q: 1, r: 0 }), { q: 1, r: 0 });

      harness.session.commit({ ...harness.session.getState(), playthroughId: 'pt-2' });
      capturedAttack!();

      expect(harness.deps.executeAttack).not.toHaveBeenCalled();
    });

    it('refuses a pending journey tap if the unit is no longer owned by the active viewer', () => {
      const state = makeFixture();
      const aiCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      state.units['foreign-u'] = {
        ...createUnit('warrior', aiCivId, { q: 0, r: 0 }, idCounters),
        id: 'foreign-u',
      };
      owned(state.civilizations, aiCivId).units.push('foreign-u');
      const harness = baseDeps(state);
      const controller = createMapInteractionController(harness.deps);
      harness.selection.setPendingIntent({ kind: 'journey', unitId: 'foreign-u' });

      controller.handleHexTap({ q: 1, r: 0 });

      expect(harness.session.getState().units['foreign-u']?.automation).toBeUndefined();
      expect(harness.selection.getPendingIntent()).toEqual({ kind: 'none' });
    });

    it('clears a stale unload pending intent when the transport no longer belongs to the current viewer', () => {
      const state = makeFixture();
      const harness = baseDeps(state);
      const controller = createMapInteractionController(harness.deps);
      harness.selection.setPendingIntent({ kind: 'unload', transportId: 'missing-transport', cargoUnitId: 'cargo-1', range: [{ q: 1, r: 0 }] });

      controller.handleHexTap({ q: 1, r: 0 });

      expect(harness.deps.clearUnloadState).toHaveBeenCalledTimes(1);
      expect(harness.selection.getPendingIntent()).toEqual({ kind: 'none' });
      expect(harness.deps.showNotification).not.toHaveBeenCalled();
    });

    it('deselects a paratrooper destroyed on the drop instead of leaving stale selection active', async () => {
      const airborne = await import('@/systems/airborne-system');
      const state = makeFixture();
      placePlayerUnit(state, 'para-1', { type: 'paratrooper', position: { q: 0, r: 0 } });
      makeVisible(state, { q: 1, r: 0 });
      const { 'para-1': _removed, ...unitsWithoutPara } = state.units;
      const killedState: GameState = { ...state, units: unitsWithoutPara };
      const spy = vi.spyOn(airborne, 'executeParadrop').mockReturnValueOnce({
        ok: true,
        state: killedState,
        flak: { damage: 100, providerId: 'flak-1', providerLabel: 'Flak' },
      });
      try {
        const harness = baseDeps(state);
        const deselectSpy = vi.spyOn(harness.deps.selectionController, 'deselectUnit');
        const controller = createMapInteractionController(harness.deps);
        harness.selection.setSelectedUnitId('para-1');
        harness.selection.setPendingIntent({ kind: 'paradrop', unitId: 'para-1' });

        controller.handleHexTap({ q: 1, r: 0 });

        expect(deselectSpy).toHaveBeenCalledTimes(1);
        expect(harness.selection.getSelectedUnitId()).toBeNull();
      } finally {
        spy.mockRestore();
      }
    });

    it('ignores stale map engagement confirmations after turn or playthrough changes for the same seat', async () => {
      const { confirmWarOnCity, confirmWarOnMinorCiv, confirmBusyWorkerTap } = await import('@/application/controllers/map-engagements');
      const state = makeFixture();
      state.playthroughId = 'eng-pt-1';
      const aiCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      const aiCity = Object.values(state.cities).find(c => c.owner === aiCivId);
      const minorId = Object.keys(state.minorCivs)[0];
      const minorCity = minorId ? Object.values(state.cities).find(c => c.owner === minorId) : undefined;
      placePlayerUnit(state, 'a1', { type: 'warrior', position: { q: 0, r: 0 } });
      placePlayerUnit(state, 'w1', {
        type: 'worker',
        position: { q: 0, r: 1 },
        workerTask: { action: 'build_road', coord: { q: 0, r: 1 } },
      });

      const harness = baseDeps(state);
      const executeMoveSpy = vi.spyOn(harness.deps.selectionController, 'executeAnimatedUnitMove');
      const capturedCityWar: Array<() => void> = [];
      let capturedWorkerConfirm: (() => void) | undefined;
      const deps = {
        ...harness.deps,
        panelViews: {
          ...harness.deps.panelViews,
          mapEngagements: {
            ...harness.deps.panelViews.mapEngagements,
            foreignCityEntry: (_layer: HTMLElement, opts: { onConfirm: () => void }) => {
              capturedCityWar.push(opts.onConfirm);
              return document.createElement('div');
            },
            workerTaskWarning: (_layer: HTMLElement, opts: { onConfirm: () => void }) => {
              capturedWorkerConfirm = opts.onConfirm;
              return document.createElement('div');
            },
          },
        },
      };

      if (aiCity) {
        confirmWarOnCity(deps, { attackerId: 'a1', cityId: aiCity.id, defenderId: aiCivId });
      }
      if (minorId && minorCity) {
        confirmWarOnMinorCiv(deps, { attackerId: 'a1', cityId: minorCity.id, minorCivId: minorId }, minorCity.position);
      }
      confirmBusyWorkerTap(deps, { unitId: 'w1', coord: { q: 1, r: 1 } });

      // Advance playthroughId on the same viewer seat before stale callbacks fire.
      const next = { ...harness.session.getState(), playthroughId: 'eng-pt-2' };
      harness.session.commit(next);

      for (const confirm of capturedCityWar) confirm();
      capturedWorkerConfirm!();

      expect(harness.session.getState()).toBe(next);
      expect(harness.deps.executeMinorCivConquest).not.toHaveBeenCalled();
      expect(executeMoveSpy).not.toHaveBeenCalled();
    });

    it('#2460 (M2.1): routes pointer tap and keyboard cursor moves through dispatchCommand, refreshes once, blocks stale repeats, and records replayable commands', () => {
      const state = makeFixture();
      const unitId = 'm21-walker';
      placePlayerUnit(state, unitId, { type: 'scout', position: { q: 2, r: 2 }, movementPointsLeft: 3 });
      const tiles = owned(state, 'map').tiles;
      tiles['2,2'] = { ...fixtureValue(tiles['2,2']), terrain: 'plains', owner: 'player' };
      tiles['3,2'] = { ...fixtureValue(tiles['3,2']), terrain: 'plains', owner: 'player' };
      tiles['4,2'] = { ...fixtureValue(tiles['4,2']), terrain: 'plains', owner: 'player' };
      makeVisible(state, { q: 2, r: 2 });
      makeVisible(state, { q: 3, r: 2 });
      makeVisible(state, { q: 4, r: 2 });
      for (const [id, unit] of Object.entries(state.units)) {
        if (id !== unitId && ['2,2', '3,2', '4,2'].includes(hexKey(unit.position))) {
          delete state.units[id];
        }
      }

      const movingIds = new Set<string>();
      const animateSpy = vi.fn((_u: unknown, _p: unknown, _onDone?: () => void) => {
        movingIds.add(unitId);
      });
      const setSelectedUnitIdSpy = vi.fn();
      const harness = baseDeps(state);
      const selectionRenderer = {
        ...fakeSelectionRenderer(),
        setSelectedUnitId: setSelectedUnitIdSpy,
        animateUnitMove: animateSpy,
        hasMovingUnit: (id: string) => movingIds.has(id),
      };
      const selectionController = createSelectionController({
        focusMap: vi.fn(),
        session: harness.session,
        audio: { playCue: vi.fn() },
        saves: createModuleBackedSaveRepository(),
        selection: harness.selection,
        renderLoop: selectionRenderer,
        bus: harness.deps.bus,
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
        currentCiv: () => fixtureValue(harness.session.getState().civilizations[harness.session.getState().currentPlayer]),
        advisorSystem: { resetMessage: vi.fn(), check: vi.fn() },
      });
      const controller = createMapInteractionController({ ...harness.deps, selectionController });
      const initialFrozen = freezePublishedState(harness.session.getState());
      const initialSeq = initialFrozen.commandSequence ?? 0;

      const sessionPublishes: number[] = [];
      harness.session.subscribe(next => sessionPublishes.push(next.commandSequence ?? 0));

      // 1. Select the unit, then move via pointer tap to (3,2)
      selectionController.selectUnit(unitId);
      setSelectedUnitIdSpy.mockClear();
      sessionPublishes.length = 0;

      controller.handleHexTap({ q: 3, r: 2 });

      expect(harness.session.getState().units[unitId]?.position).toEqual({ q: 3, r: 2 });
      expect(harness.session.getState().commandSequence).toBe(initialSeq + 1);
      expect(sessionPublishes).toEqual([initialSeq + 1]);
      expect(animateSpy).toHaveBeenCalledTimes(1);

      // 2. Repeated stale input while animation is still in flight neither charges movement nor animates twice
      const mpAfterFirst = harness.session.getState().units[unitId]!.movementPointsLeft;
      controller.handleHexTap({ q: 4, r: 2 });
      expect(harness.session.getState().units[unitId]?.position).toEqual({ q: 3, r: 2 });
      expect(harness.session.getState().units[unitId]?.movementPointsLeft).toBe(mpAfterFirst);
      expect(harness.session.getState().commandSequence).toBe(initialSeq + 1);
      expect(animateSpy).toHaveBeenCalledTimes(1);

      // Stale expectedRevision direct dispatch is also rejected without charging or recording
      const staleDirect = dispatchPlayerMoveCommand(
        { session: harness.session, bus: harness.deps.bus },
        { unitId, to: { q: 4, r: 2 }, expectedRevision: { turn: initialFrozen.turn, commandSequence: initialSeq } },
      );
      expect(staleDirect.ok).toBe(false);
      expect(harness.session.getState().commandSequence).toBe(initialSeq + 1);

      // Finish animation and settle focus — selection refreshes once
      movingIds.delete(unitId);
      vi.advanceTimersByTime(500);
      expect(setSelectedUnitIdSpy).toHaveBeenCalledTimes(1);
      expect(setSelectedUnitIdSpy).toHaveBeenCalledWith(unitId);

      // 3. Keyboard cursor routes Enter into the exact same controller/reducer path to move to (4,2)
      const cursor = installKeyboardMapCursor({
        target: document,
        getState: () => harness.session.getState(),
        getSelectedUnitId: () => harness.selection.getSelectedUnitId(),
        getViewCenter: () => ({ q: 3, r: 2 }),
        isInteractionBlocked: () => false,
        onCursorChange: () => {},
        announce: () => {},
        onTap: coord => controller.handleHexTap(coord),
      });
      try {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      } finally {
        cursor.dispose();
      }

      expect(harness.session.getState().units[unitId]?.position).toEqual({ q: 4, r: 2 });
      expect(harness.session.getState().commandSequence).toBe(initialSeq + 2);

      // 4. Recorded accepted commands replay cleanly against the frozen initial state to the exact live state
      const recorded = getAcceptedCommandsForSession(harness.session);
      expect(recorded).toHaveLength(2);
      expect(recorded[0]!.resultingSequence).toBe(initialSeq + 1);
      expect(recorded[1]!.resultingSequence).toBe(initialSeq + 2);

      let replayed = initialFrozen;
      for (const entry of recorded) {
        const step = dispatchCommand(replayed, entry.command);
        expect(step.ok).toBe(true);
        if (!step.ok) return;
        expect(step.commandSequence).toBe(entry.resultingSequence);
        replayed = step.state;
      }
      expect(canonicalHash(replayed)).toBe(canonicalHash(harness.session.getState()));
    });

    it('#2461 (M2.2): real click, hotkey, embark/unload, auto-explore, and turn advancement produce one animation, fresh highlights, no phantom animation on refusal, and usable selection', () => {
      const state = makeFixture();
      const map = owned(state, 'map');
      map.tiles['2,2'] = { ...fixtureValue(map.tiles['2,2']), terrain: 'plains', owner: 'player' };
      map.tiles['3,2'] = { ...fixtureValue(map.tiles['3,2']), terrain: 'plains', owner: 'player' };
      map.tiles['4,2'] = { ...fixtureValue(map.tiles['4,2']), terrain: 'coast', owner: null };
      map.tiles['5,2'] = { ...fixtureValue(map.tiles['5,2']), terrain: 'plains', owner: 'player' };
      map.tiles['6,2'] = { ...fixtureValue(map.tiles['6,2']), terrain: 'plains', owner: 'player' };
      map.tiles['2,6'] = { ...fixtureValue(map.tiles['2,6']), terrain: 'plains', owner: null };
      map.tiles['3,6'] = { ...fixtureValue(map.tiles['3,6']), terrain: 'plains', owner: null };
      map.tiles['4,6'] = { ...fixtureValue(map.tiles['4,6']), terrain: 'plains', owner: null };
      map.tiles['5,6'] = { ...fixtureValue(map.tiles['5,6']), terrain: 'plains', owner: null };
      map.tiles['6,6'] = { ...fixtureValue(map.tiles['6,6']), terrain: 'plains', owner: null };
      map.tiles['7,6'] = { ...fixtureValue(map.tiles['7,6']), terrain: 'plains', owner: null };
      for (const [id, unit] of Object.entries(state.units)) {
        if (['2,2', '3,2', '4,2', '5,2', '6,2', '2,6', '3,6', '4,6', '5,6', '6,6', '7,6', '2,4', '3,4', '4,4', '5,4'].includes(hexKey(unit.position))) {
          delete state.units[id];
        }
      }
      placeCity(state, 'm22-home', 'player', { q: 6, r: 2 });
      const rivalId = Object.keys(state.civilizations).find(id => id !== 'player');
      if (rivalId) {
        map.tiles['10,8'] = { ...fixtureValue(map.tiles['10,8']), terrain: 'plains', owner: rivalId };
        placeCity(state, 'm22-rival-home', rivalId, { q: 10, r: 8 });
      }
      placePlayerUnit(state, 'm22-soldier', { type: 'warrior', position: { q: 2, r: 2 }, movementPointsLeft: 2 });
      placePlayerUnit(state, 'm22-transport', { type: 'transport', position: { q: 4, r: 2 }, movementPointsLeft: 4 });
      placePlayerUnit(state, 'm22-explorer', { type: 'warrior', position: { q: 2, r: 6 }, movementPointsLeft: 2 });
      placePlayerUnit(state, 'm22-marcher', {
        type: 'warrior',
        position: { q: 2, r: 4 },
        movementPointsLeft: 0,
        automation: { mode: 'journey', destination: { q: 5, r: 4 } },
      });
      map.tiles['2,4'] = { ...fixtureValue(map.tiles['2,4']), terrain: 'plains', owner: null };
      map.tiles['3,4'] = { ...fixtureValue(map.tiles['3,4']), terrain: 'plains', owner: null };
      map.tiles['4,4'] = { ...fixtureValue(map.tiles['4,4']), terrain: 'plains', owner: null };
      map.tiles['5,4'] = { ...fixtureValue(map.tiles['5,4']), terrain: 'plains', owner: null };
      makeVisible(state, { q: 2, r: 2 });
      makeVisible(state, { q: 3, r: 2 });
      makeVisible(state, { q: 4, r: 2 });
      makeVisible(state, { q: 5, r: 2 });
      makeVisible(state, { q: 2, r: 6 });
      makeVisible(state, { q: 2, r: 4 });
      makeVisible(state, { q: 3, r: 4 });
      makeVisible(state, { q: 4, r: 4 });
      makeVisible(state, { q: 5, r: 4 });
      // Ensure unexplored land ahead on row 6 so auto-explore moves without touching (5,2)
      delete owned(owned(state.civilizations, 'player'), 'visibility').tiles['5,6'];
      delete owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,6'];
      delete owned(owned(state.civilizations, 'player'), 'visibility').tiles['7,6'];

      const animateMoveSpy = vi.fn();
      const animateSlideSpy = vi.fn();
      const animateAppearSpy = vi.fn();
      const setHighlightsSpy = vi.fn();
      const showNotificationSpy = vi.fn();
      const harness = baseDeps(state, { showNotification: showNotificationSpy });
      const selectionRenderer = {
        ...fakeSelectionRenderer(),
        animateUnitMove: animateMoveSpy,
        animateUnitSlide: animateSlideSpy,
        animateUnitAppear: animateAppearSpy,
        setHighlights: setHighlightsSpy,
      };
      const selectionController = createSelectionController({
        focusMap: vi.fn(),
        session: harness.session,
        audio: { playCue: vi.fn() },
        saves: createModuleBackedSaveRepository(),
        selection: harness.selection,
        renderLoop: selectionRenderer,
        bus: harness.deps.bus,
        uiLayer: document.createElement('div'),
        panelViews,
        host: createPanelHost(document.createElement('div')),
        ceremonies: fakeCeremonies(),
        getInfoPanel: () => document.getElementById('info-panel'),
        showNotification: showNotificationSpy,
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
        currentCiv: () => fixtureValue(harness.session.getState().civilizations[harness.session.getState().currentPlayer]),
        advisorSystem: { resetMessage: vi.fn(), check: vi.fn() },
      });
      const controller = createMapInteractionController({
        ...harness.deps,
        renderLoop: selectionRenderer as unknown as typeof harness.deps.renderLoop,
        selectionController,
      });

      // 1. Real click move (2,2) -> (3,2): 1 animation + fresh highlights
      selectionController.selectUnit('m22-soldier');
      setHighlightsSpy.mockClear();
      controller.handleHexTap({ q: 3, r: 2 });
      vi.advanceTimersByTime(500);
      expect(harness.session.getState().units['m22-soldier']?.position).toEqual({ q: 3, r: 2 });
      expect(animateMoveSpy).toHaveBeenCalledTimes(1);
      expect(setHighlightsSpy).toHaveBeenCalled();

      // 2. Refusal (tapping unreachable distant tile): zero phantom animation, selection remains usable
      animateMoveSpy.mockClear();
      controller.handleHexTap({ q: 0, r: 0 });
      expect(animateMoveSpy).not.toHaveBeenCalled();
      expect(harness.selection.getSelectedUnitId()).toBe('m22-soldier');

      // 3. Real click embark onto adjacent transport at (4,2) through dispatchCommand
      const seqBeforeEmbark = harness.session.getState().commandSequence ?? 0;
      controller.handleHexTap({ q: 4, r: 2 });
      expect(harness.session.getState().units['m22-soldier']?.transportId).toBe('m22-transport');
      expect(harness.session.getState().commandSequence).toBe(seqBeforeEmbark + 1);
      expect(animateSlideSpy).toHaveBeenCalledTimes(1);
      expect(harness.selection.getSelectedUnitId()).toBe('m22-transport');
      assertCargoReciprocity(harness.session.getState());

      // 4. Auto-explore + turn advancement (processTurn) run standing orders through dispatchCommand
      const seqBeforeAuto = harness.session.getState().commandSequence ?? 0;
      selectionController.startAutoExplore('m22-explorer');
      expect(harness.session.getState().commandSequence).toBeGreaterThan(seqBeforeAuto);
      const seqBeforeTurn = harness.session.getState().commandSequence ?? 0;
      const afterTurn = processTurn(harness.session.getState(), harness.deps.bus);
      harness.session.commit(afterTurn);
      expect(afterTurn.turn).toBe(state.turn + 1);
      expect(afterTurn.commandSequence).toBeGreaterThan(seqBeforeTurn);
      expect(afterTurn.units['m22-marcher']?.position).toEqual({ q: 4, r: 4 });

      // Disembark via selecting the transport, pending unload intent, and keyboard cursor Enter on (5,2)
      selectionController.selectUnit('m22-transport');
      const infoPanel = document.createElement('div');
      infoPanel.id = 'info-panel';
      document.body.appendChild(infoPanel);
      try {
        harness.selection.setPendingIntent({
          kind: 'unload',
          transportId: 'm22-transport',
          cargoUnitId: 'm22-soldier',
          range: [{ q: 5, r: 2 }],
        });
        const seqBeforeUnload = harness.session.getState().commandSequence ?? 0;
        const tappedCoords: Array<{ q: number; r: number }> = [];
        const cursor = installKeyboardMapCursor({
          target: document,
          getState: () => harness.session.getState(),
          getSelectedUnitId: () => harness.selection.getSelectedUnitId(),
          getViewCenter: () => ({ q: 4, r: 2 }),
          isInteractionBlocked: () => false,
          onCursorChange: () => {},
          announce: () => {},
          onTap: coord => {
            tappedCoords.push(coord);
            controller.handleHexTap(coord);
          },
        });
        try {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        } finally {
          cursor.dispose();
        }
        expect(tappedCoords).toEqual([{ q: 5, r: 2 }]);
        expect(showNotificationSpy.mock.calls.at(-1)).toEqual(['Warrior disembarked from Transport.', 'info']);
        expect(harness.session.getState().units['m22-soldier']?.transportId).toBeUndefined();
        expect(harness.session.getState().units['m22-soldier']?.position).toEqual({ q: 5, r: 2 });
        expect(harness.session.getState().commandSequence).toBe(seqBeforeUnload + 1);
        expect(animateAppearSpy).toHaveBeenCalledTimes(1);
        assertCargoReciprocity(harness.session.getState());

        const recorded = getAcceptedCommandsForSession(harness.session);
        expect(recorded.map(r => r.command.type)).toEqual(['unit:move', 'unit:embark', 'unit:action', 'unit:disembark']);
      } finally {
        infoPanel.remove();
      }
    });

    it('#2464 (M2.4): garrisoned city exposes both attack-defender and bombard-city, repeated open/cancel cycles mutate nothing, firing refreshes health/availability immediately, and second action revalidates eligibility', () => {
      const state = makeFixture();
      const aiCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiCivId];
      ownedDiplomacy(owned(state.civilizations, aiCivId)).atWarWith = ['player'];
      const map = owned(state, 'map');
      for (const tile of Object.values(map.tiles)) {
        tile.terrain = 'grassland';
        tile.elevation = 'lowland';
        tile.hasRiver = false;
      }
      const cityCoord = { q: 4, r: 2 };
      const artyCoord = { q: 2, r: 2 };
      const city = placeCity(state, 'enemy-port', aiCivId, cityCoord);
      city.hp = 100;
      placeEnemyUnit(state, 'garrison-u', aiCivId, { type: 'swordsman', position: cityCoord, health: 100 });
      placePlayerUnit(state, 'player-arty', { type: 'artillery', position: artyCoord, health: 100 });
      makeVisible(state, artyCoord);
      makeVisible(state, cityCoord);

      document.body.innerHTML = '<div id="info-panel"></div>';
      const infoPanel = document.getElementById('info-panel')!;

      try {
        const bus = new EventBus();
        const bombardedEvents: number[] = [];
        bus.on('city:bombarded', ev => bombardedEvents.push(ev.hpLost));

        const session = createGameSession(freezePublishedState(state));
        const selection = createSelectionStore();
        const selectionController = makeRealSelectionController(session, selection);
        const harness = baseDeps(state, {
          session,
          selection,
          selectionController,
          bus,
          bombardCity: (attackerId, cityId) => {
            dispatchPlayerBombardCityCommand({ session, bus }, { attackerId, cityId });
            selectionController.refreshSelectedUnitAfterCombat();
          },
        });
        const controller = createMapInteractionController(harness.deps);

        const baselineHash = canonicalHash(session.getState());
        const baselineSeq = session.getState().commandSequence ?? 0;

        // 5 open/cancel preview cycles on the garrisoned city: both options stay reachable, zero mutations
        for (let i = 0; i < 5; i++) {
          selectionController.selectUnit('player-arty');
          controller.handleHexTap(cityCoord);
          expect(infoPanel.querySelector('#btn-attack-defender')).not.toBeNull();
          expect(infoPanel.querySelector('#btn-bombard-city')).not.toBeNull();
          (infoPanel.querySelector('#btn-cancel-assault') as HTMLButtonElement).click();
        }
        expect(canonicalHash(session.getState())).toBe(baselineHash);
        expect(session.getState().commandSequence ?? 0).toBe(baselineSeq);
        expect(getAcceptedCommandsForSession(session)).toHaveLength(0);
        expect(bombardedEvents).toEqual([]);

        // Open once more and fire ranged city bombardment
        selectionController.selectUnit('player-arty');
        controller.handleHexTap(cityCoord);
        (infoPanel.querySelector('#btn-bombard-city') as HTMLButtonElement).click();

        const afterFire = session.getState();
        expect(afterFire.cities['enemy-port']?.hp).toBeLessThan(100);
        expect(afterFire.units['garrison-u']?.health).toBe(100);
        expect(afterFire.units['player-arty']?.hasActed).toBe(true);
        expect(afterFire.commandSequence).toBe(baselineSeq + 1);
        expect(bombardedEvents).toHaveLength(1);

        // Second bombardment attempt immediately revalidates current eligibility and is rejected cleanly
        const secondAttempt = dispatchPlayerBombardCityCommand({ session, bus }, {
          attackerId: 'player-arty',
          cityId: 'enemy-port',
        });
        expect(secondAttempt.ok).toBe(false);
        if (!secondAttempt.ok) expect(secondAttempt.reason).toBe('no-action-points');
        expect(bombardedEvents).toHaveLength(1);
        expect(getAcceptedCommandsForSession(session)).toHaveLength(1);
      } finally {
        infoPanel.remove();
      }
    });

    it('#2465 (M2.5): real city founding -> selectable city -> empty city panel queue add/reorder/remove/reopen/lost-eligibility -> real tech panel selection', () => {
      const state = makeFixture();
      const map = owned(state, 'map');
      map.wrapsHorizontally = false;
      for (const tile of Object.values(map.tiles)) {
        tile.terrain = 'grassland';
        tile.elevation = 'lowland';
        tile.hasRiver = false;
      }
      state.cities = {};
      for (const civId of Object.keys(state.civilizations)) {
        owned(state.civilizations, civId).cities = [];
      }
      const aiCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      placeCity(state, 'ai-cap', aiCivId, { q: 11, r: 11 });
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['writing'];
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = null;
      owned(owned(state.civilizations, 'player'), 'techState').researchQueue = [];
      const settlerPos = { q: 4, r: 4 };
      placePlayerUnit(state, 'settler-m25', { type: 'settler', position: settlerPos });
      makeVisible(state, settlerPos);

      const uiLayer = document.createElement('div');
      document.body.innerHTML = '';
      document.body.appendChild(uiLayer);

      try {
        const bus = new EventBus();
        const session = createGameSession(freezePublishedState(state));
        const selection = createSelectionStore();
        const selectionController = makeRealSelectionController(session, selection);
        const openCityPanelSpy = vi.fn();
        const harness = baseDeps(state, {
          session,
          selection,
          selectionController,
          bus,
          openCityPanelForCity: openCityPanelSpy,
        });
        const controller = createMapInteractionController(harness.deps);

        // 1. Found city through command -> settler consumed, city immediately selectable on tap
        const founded = dispatchPlayerFoundCityCommand({ session, bus }, { settlerId: 'settler-m25' });
        expect(founded.ok).toBe(true);
        if (!founded.ok) return;
        expect(session.getState().units['settler-m25']).toBeUndefined();
        controller.handleHexTap(settlerPos);
        expect(openCityPanelSpy).toHaveBeenCalledWith(expect.objectContaining({ id: founded.cityId }));

        // 2. Empty real city panel -> queue 1st item (warrior) -> queue 2nd item (library) -> reorder -> remove -> reopen
        const openRealCityPanel = () => {
          uiLayer.innerHTML = '';
          const live = session.getState();
          const city = fixtureValue(live.cities[founded.cityId]);
          return panelViews.city.cityPanel(uiLayer, city, live, {
            art: spriteArt,
            onBuild: (cityId, itemId) => {
              dispatchPlayerCityProductionCommand({ session, bus }, { cityId, edit: { kind: 'enqueue', itemId } });
              return session.getState();
            },
            onMoveQueueItem: (cityId, fromIndex, toIndex) => {
              const rev = session.getState().cities[cityId]?.productionMaterials?.queueRevision ?? 0;
              dispatchPlayerCityProductionCommand({ session, bus }, {
                cityId,
                edit: { kind: 'reorder', fromIndex, toIndex, expectedQueueRevision: rev },
              });
              return session.getState();
            },
            onRemoveQueueItem: (cityId, index) => {
              const rev = session.getState().cities[cityId]?.productionMaterials?.queueRevision ?? 0;
              dispatchPlayerCityProductionCommand({ session, bus }, {
                cityId,
                edit: { kind: 'remove', index, expectedQueueRevision: rev },
              });
              return session.getState();
            },
            onOpenWonderPanel: () => {},
            onClose: () => {},
          });
        };

        openRealCityPanel();
        expect(session.getState().cities[founded.cityId]?.productionQueue).toEqual([]);

        const warriorBtn = uiLayer.querySelector<HTMLElement>('.build-item[data-item-id="warrior"]');
        expect(warriorBtn).not.toBeNull();
        warriorBtn!.click();
        expect(session.getState().cities[founded.cityId]?.productionQueue).toEqual(['warrior']);

        const libraryBtn = uiLayer.querySelector<HTMLElement>('.build-item[data-item-id="library"]');
        expect(libraryBtn).not.toBeNull();
        libraryBtn!.click();
        expect(session.getState().cities[founded.cityId]?.productionQueue).toEqual(['warrior', 'library']);

        // Reorder follow-up slot 1 (library) up to active slot 0 via real queue UI button
        const moveUpBtn = uiLayer.querySelector<HTMLButtonElement>('[data-queue-action="up"][data-queue-index="1"]');
        expect(moveUpBtn).not.toBeNull();
        moveUpBtn!.click();
        expect(session.getState().cities[founded.cityId]?.productionQueue).toEqual(['library', 'warrior']);

        // Remove follow-up slot 1 (warrior) via real queue UI button
        const removeBtn = uiLayer.querySelector<HTMLButtonElement>('[data-queue-action="remove"][data-queue-index="1"]');
        expect(removeBtn).not.toBeNull();
        removeBtn!.click();
        expect(session.getState().cities[founded.cityId]?.productionQueue).toEqual(['library']);

        // Repeat & reopen: active item (Library) and ETA text stay truthful; duplicate enqueue is rejected
        openRealCityPanel();
        expect(uiLayer.textContent).toContain('Library');
        const duplicateAttempt = dispatchPlayerCityProductionCommand({ session, bus }, {
          cityId: founded.cityId,
          edit: { kind: 'enqueue', itemId: 'library' },
        });
        expect(duplicateAttempt.ok).toBe(false);
        if (!duplicateAttempt.ok) expect(duplicateAttempt.reason).toBe('duplicate');

        // 3. Real tech panel selection updates visible current research immediately
        uiLayer.innerHTML = '';
        panelViews.knowledge.tech(uiLayer, session.getState(), {
          onQueueResearch: techId => {
            dispatchPlayerSelectTechCommand({ session, bus }, { edit: { kind: 'enqueue', techId } });
            return session.getState();
          },
          onMoveQueuedResearch: (fromIndex, toIndex) => {
            dispatchPlayerSelectTechCommand({ session, bus }, { edit: { kind: 'move', fromIndex, toIndex } });
            return session.getState();
          },
          onRemoveQueuedResearch: index => {
            dispatchPlayerSelectTechCommand({ session, bus }, { edit: { kind: 'remove', index } });
            return session.getState();
          },
          onClose: () => {},
        });
        const availableCard = uiLayer.querySelector<HTMLElement>('.tech-item[data-state="available"]');
        expect(availableCard).not.toBeNull();
        const chosenTechId = availableCard!.dataset.techId!;
        availableCard!.click();
        expect(session.getState().civilizations.player?.techState.currentResearch).toBe(chosenTechId);
        expect(uiLayer.textContent).toContain('Researching:');

        // All accepted actions recorded in order
        expect(getAcceptedCommandsForSession(session).map(r => r.command.type)).toEqual([
          'city:found',
          'city:set-production',
          'city:set-production',
          'city:set-production',
          'city:set-production',
          'tech:select',
        ]);
      } finally {
        uiLayer.remove();
      }
    });
  });
});
