import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState, Unit } from '@/core/types';
import { createGameSession } from '@/application/game-session';
import { createPlayerUnitActions } from '@/application/controllers/player-unit-actions';
import { createUnitActionCommands } from '@/application/controllers/selection-commands-unit-actions';
import type { PlayerActionControllerDeps } from '@/application/controllers/player-action-shared';
import type { SelectionCommonDeps, SelectionCore } from '@/application/controllers/selection-shared';
import { hexKey } from '@/kernel/hex-utils';
import { PILLAGE_BLOCKER_MESSAGES } from '@/domain/logistics/pillage.commands';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { getPropagandistOffersForViewer } from '@/systems/propagandist-system';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

describe('selection-commands-unit-actions onUsePropagandistAction', () => {
  it('refuses a stale Rally offer after embarkation without committing or emitting', () => {
    const state = createNewGame('rome', 'propagandist-stale-offer', 'small');
    const actorId = state.currentPlayer;
    const city = foundCity(actorId, { q: 1, r: 1 }, state.map, state.idCounters);
    city.spyUnrestBonus = 10;
    const unit = createUnit('propagandist', actorId, city.position, state.idCounters);
    state.cities[city.id] = city;
    state.units[unit.id] = unit;
    const [offer] = getPropagandistOffersForViewer(state, actorId, unit.id);
    expect(offer).toMatchObject({ action: 'rally', cityId: city.id });

    unit.transportId = 'ship';
    const session = createGameSession(state);
    const bus = new EventBus();
    const emit = vi.spyOn(bus, 'emit');
    const showNotification = vi.fn();
    const selectUnit = vi.fn();
    const publishState = vi.fn();
    session.subscribe(publishState);
    const commands = createUnitActionCommands(
      { session, bus, showNotification } as unknown as SelectionCommonDeps,
      { selectUnit } as unknown as SelectionCore,
      { unitId: unit.id },
    );
    const before = session.getState();
    const { action, cityId } = fixtureValue(offer);

    expect(commands.onUsePropagandistAction?.(unit.id, action, cityId)).toBe('invalid-unit');
    expect(session.getState()).toBe(before);
    expect(publishState).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
    expect(selectUnit).not.toHaveBeenCalled();
  });
});

function makeMinorCivPillageFixture(seed = 'pillage-minor-ctrl'): {
  state: GameState;
  minorCivId: string;
  tileKey: string;
} {
  const state = createNewGame({
    civType: 'rome',
    mapSize: 'small',
    opponentCount: 1,
    gameTitle: 'pillage-ctrl',
    seed,
  });

  const minor = Object.values(state.minorCivs).find(mc => !mc.isDestroyed)!;
  const targetTile = Object.values(state.map.tiles).find(
    tile => tile.terrain === 'grassland' || tile.terrain === 'plains',
  )!;
  const tileKey = hexKey(targetTile.coord);
  owned(state, 'map').tiles[tileKey] = {
    ...draftOf(targetTile),
    owner: minor.id,
    improvement: 'farm',
    improvementTurnsLeft: 0,
    hasRoad: false,
  };

  const unit: Unit = {
    id: 'u-pillager',
    type: 'warrior',
    owner: 'player',
    position: { ...targetTile.coord },
    movementPointsLeft: 2,
    health: 70,
    experience: 0,
    hasMoved: false,
    hasActed: false,
    isResting: false,
  };
  state.units = { ...state.units, [unit.id]: unit };
  owned(state.civilizations, 'player').units = [...fixtureValue(state.civilizations.player).units, unit.id];

  return { state, minorCivId: minor.id, tileKey };
}

function setupPillageController(state: GameState) {
  const session = createGameSession(state);
  const bus = new EventBus();
  const showNotification = vi.fn();
  const selectUnit = vi.fn();

  const playerUnitActions = createPlayerUnitActions({
    session,
    bus,
    currentCiv: () => session.getState().civilizations[session.getState().currentPlayer]!,
    showNotification,
    selectionController: { selectUnit, deselectUnit: vi.fn(), selectNextUnit: vi.fn() },
  } as unknown as PlayerActionControllerDeps);

  const deps = {
    session,
    bus,
    showNotification,
    ensurePlayerWarState: playerUnitActions.ensurePlayerWarState,
  } as unknown as SelectionCommonDeps;

  const core = { selectUnit, deselectUnit: vi.fn() } as unknown as SelectionCore;
  const commands = createUnitActionCommands(deps, core, { unitId: 'u-pillager' } as never);
  return { session, bus, commands, showNotification, selectUnit };
}

describe('selection-commands-unit-actions onPillage (#1755 P1)', () => {
  it('never declares war for a pillage a spent unit cannot perform', () => {
    const { state, minorCivId } = makeMinorCivPillageFixture();
    owned(state.units, 'u-pillager').hasActed = true;
    const { session, commands } = setupPillageController(state);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    commands.onPillage!('u-pillager');
    expect(session.getState().civilizations.player?.diplomacy.atWarWith).not.toContain(minorCivId);
    expect(confirm).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('declares war on a peaceful city-state via ensurePlayerWarState before pillaging its tile', () => {
    const { state, minorCivId, tileKey } = makeMinorCivPillageFixture('pillage-minor-declare');
    const goldBefore = fixtureValue(state.civilizations.player).gold;
    const { session, bus, commands, showNotification, selectUnit } = setupPillageController(state);

    const pillageEvents: unknown[] = [];
    bus.on('pillage:resolved', payload => pillageEvents.push(payload));

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    commands.onPillage!('u-pillager');

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]![0]).toContain('pillaging it declares war');

    const after = session.getState();
    expect(fixtureValue(after.civilizations.player).diplomacy.atWarWith).toContain(minorCivId);
    expect(after.minorCivs[minorCivId]!.diplomacy.atWarWith).toContain('player');
    expect(after.map.tiles[tileKey]!.improvement).toBe('none');
    expect(after.units['u-pillager']!.health).toBe(95);
    expect(after.units['u-pillager']!.hasActed).toBe(true);
    expect(fixtureValue(after.civilizations.player).gold).toBeGreaterThan(goldBefore);
    expect(pillageEvents).toHaveLength(1);
    expect(selectUnit).toHaveBeenCalledWith('u-pillager');
    expect(showNotification).toHaveBeenCalledWith(expect.stringContaining('Pillaged'), 'success');
  });

  it.each(['tile owner', 'improvement'] as const)('refuses a stale confirmation when the %s changes', changed => {
    const { state, tileKey } = makeMinorCivPillageFixture('pillage-stale-terms');
    const rival = fixtureValue(Object.keys(state.civilizations).find(id => id !== 'player'));
    const { session, bus, commands, showNotification } = setupPillageController(state);
    const announced = vi.fn();
    bus.on('pillage:resolved', announced);
    bus.on('diplomacy:war-declared', announced);
    let beforeConfirm = session.getState();
    vi.spyOn(window, 'confirm').mockImplementation(() => {
      const live = session.getState();
      const tile = fixtureValue(live.map.tiles[tileKey]);
      const newTile = changed === 'tile owner' ? { ...tile, owner: rival } : { ...tile, improvement: 'fort' as const };
      session.commit({ ...live, map: { ...live.map, tiles: { ...live.map.tiles, [tileKey]: newTile } } });
      beforeConfirm = session.getState();
      return true;
    });

    commands.onPillage!('u-pillager');

    expect(session.getState()).toBe(beforeConfirm);
    expect(announced).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('leaves the city-state at peace and the improvement intact when the player cancels confirmation', () => {
    const { state, minorCivId, tileKey } = makeMinorCivPillageFixture('pillage-minor-cancel');
    const { session, commands } = setupPillageController(state);

    vi.spyOn(window, 'confirm').mockReturnValue(false);

    commands.onPillage!('u-pillager');

    const after = session.getState();
    expect(fixtureValue(after.civilizations.player).diplomacy.atWarWith).not.toContain(minorCivId);
    expect(after.minorCivs[minorCivId]!.diplomacy.atWarWith).not.toContain('player');
    expect(after.map.tiles[tileKey]!.improvement).toBe('farm');
    expect(after.units['u-pillager']!.hasActed).toBe(false);
  });

  it('refuses with a typed warning when war cannot be declared on the tile owner (player is a vassal)', () => {
    const { state, minorCivId, tileKey } = makeMinorCivPillageFixture('pillage-vassal-refused');
    const aiId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    // A vassal's overlord controls war and peace, so setMinorCivWarState refuses.
    ownedDiplomacy(owned(state.civilizations, 'player')).vassalage.overlord = aiId;

    const { session, commands, showNotification } = setupPillageController(state);
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    commands.onPillage!('u-pillager');

    const after = session.getState();
    expect(fixtureValue(after.civilizations.player).diplomacy.atWarWith).not.toContain(minorCivId);
    expect(after.map.tiles[tileKey]!.improvement).toBe('farm');
    expect(after.units['u-pillager']!.hasActed).toBe(false);
    expect(showNotification).toHaveBeenCalledWith(PILLAGE_BLOCKER_MESSAGES['not-at-war'], 'warning');
  });

  it.each(['changed playthrough', 'moved worker', 'changed improvement'] as const)(
    'refuses replacement without spending a charge or emitting events after a %s',
    (change) => {
      const state = createNewGame({
        civType: 'rome',
        mapSize: 'small',
        opponentCount: 1,
        gameTitle: 'replace-guard',
        seed: 'replace-guard-seed',
      });
      state.playthroughId = 'run-replace-1';
      const [first, second] = Object.values(state.map.tiles).filter(t => t.terrain === 'grassland');
      const tile = fixtureValue(first);
      const otherTile = fixtureValue(second);
      const key = hexKey(tile.coord);
      for (const site of [tile, otherTile]) {
        owned(state, 'map').tiles[hexKey(site.coord)] = {
          ...draftOf(site), owner: 'player', hasRiver: true, improvement: 'farm', improvementTurnsLeft: 0,
        };
      }
      const worker: Unit = {
        id: 'u-worker',
        type: 'worker',
        owner: 'player',
        position: { ...tile.coord },
        movementPointsLeft: 2,
        health: 100,
        experience: 0,
        hasMoved: false,
        hasActed: false,
        isResting: false,
      };
      state.units = { ...state.units, 'u-worker': worker };
      owned(state.civilizations, 'player').units = [...fixtureValue(state.civilizations.player).units, 'u-worker'];

      const session = createGameSession(state);
      const bus = new EventBus();
      const improvementStarted = vi.fn();
      bus.on('improvement:started', improvementStarted);
      const workerReplacementConfirm = vi.fn();
      const selectUnit = vi.fn();
      const showNotification = vi.fn();
      const deps = {
        session,
        bus,
        uiLayer: document.createElement('div'),
        selection: { getSelectedUnitId: () => 'u-worker' },
        panelViews: { mapEngagements: { workerReplacementConfirm } },
        showNotification,
      } as unknown as SelectionCommonDeps;
      const core = { selectUnit, deselectUnit: vi.fn() } as unknown as SelectionCore;
      const commands = createUnitActionCommands(deps, core, { unitId: 'u-worker' } as never);

      commands.onReplaceImprovement!('watermill');
      expect(workerReplacementConfirm).toHaveBeenCalledTimes(1);
      const modalCallbacks = workerReplacementConfirm.mock.calls[0]![1] as { onCancel: () => void; onConfirm: () => void };

      const before = session.getState();
      let changed: GameState = { ...before, playthroughId: 'run-replace-2' };
      if (change === 'moved worker') {
        changed = { ...before, units: { ...before.units, [worker.id]: { ...worker, position: otherTile.coord } } };
      }
      if (change === 'changed improvement') {
        const currentTile = fixtureValue(before.map.tiles[key]);
        changed = { ...before, map: { ...before.map, tiles: { ...before.map.tiles, [key]: { ...currentTile, improvement: 'fort' } } } };
      }
      session.commit(changed);
      const beforeConfirm = session.getState();
      modalCallbacks.onConfirm();
      expect(session.getState()).toBe(beforeConfirm);
      expect(improvementStarted).not.toHaveBeenCalled();
      expect(showNotification).not.toHaveBeenCalled();
      expect(selectUnit).not.toHaveBeenCalled();

      // Replaying either callback after settlement has no effect even if the original terms return.
      session.commit(state);
      const restored = session.getState();
      modalCallbacks.onCancel();
      modalCallbacks.onConfirm();
      expect(session.getState()).toBe(restored);
      expect(selectUnit).not.toHaveBeenCalled();
    },
  );

  it('aborts onPillage when playthroughId changes while window.confirm is open and ignores foreign units in onChoosePromotion and air cancels', async () => {
    const { createAirCommands } = await import('@/application/controllers/selection-commands-air');
    const { state: baseState, minorCivId, tileKey } = makeMinorCivPillageFixture('pillage-stale-confirm');
    const state = { ...baseState, playthroughId: 'pillage-run-1' };
    const { session, commands } = setupPillageController(state);

    vi.spyOn(window, 'confirm').mockImplementation(() => {
      session.commit({ ...session.getState(), playthroughId: 'pillage-run-2' });
      return true;
    });

    commands.onPillage!('u-pillager');

    const after = session.getState();
    expect(fixtureValue(after.civilizations.player).diplomacy.atWarWith).not.toContain(minorCivId);
    expect(after.map.tiles[tileKey]!.improvement).toBe('farm');
    expect(after.units['u-pillager']!.hasActed).toBe(false);

    // onChoosePromotion ignores foreign units
    const enemyUnit = Object.values(after.units).find(u => u.owner !== after.currentPlayer)!;
    const beforePromo = session.getState();
    commands.onChoosePromotion!(enemyUnit.id, 'shock' as never);
    expect(session.getState()).toBe(beforePromo);

    // onCancelParadrop and onCancelAirAssault ignore foreign units
    const setPendingIntent = vi.fn();
    const selectUnit = vi.fn();
    const airCommands = createAirCommands(
      {
        session,
        selection: {
          getPendingIntent: () => ({ kind: 'paradrop' as const, unitId: enemyUnit.id }),
          setPendingIntent,
        },
        showNotification: vi.fn(),
      } as unknown as SelectionCommonDeps,
      { selectUnit } as unknown as SelectionCore,
      { unitId: enemyUnit.id },
    );
    airCommands.onCancelParadrop!(enemyUnit.id);
    expect(setPendingIntent).not.toHaveBeenCalled();
    expect(selectUnit).not.toHaveBeenCalled();

    const airAssaultCommands = createAirCommands(
      {
        session,
        selection: {
          getPendingIntent: () => ({ kind: 'air-assault' as const, unitId: enemyUnit.id }),
          setPendingIntent,
        },
        showNotification: vi.fn(),
      } as unknown as SelectionCommonDeps,
      { selectUnit } as unknown as SelectionCore,
      { unitId: enemyUnit.id },
    );
    airAssaultCommands.onCancelAirAssault!(enemyUnit.id);
    expect(setPendingIntent).not.toHaveBeenCalled();
    expect(selectUnit).not.toHaveBeenCalled();
  });
});
