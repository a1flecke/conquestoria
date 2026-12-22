import { draftOf } from '@/core/types/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/core/event-bus';
import { createNewGame } from '@/core/game-state';
import type { GameState, Unit } from '@/core/types';
import { createGameSession } from '@/app/game-session';
import { createPlayerUnitActions } from '@/app/controllers/player-unit-actions';
import { createUnitActionCommands } from '@/app/controllers/selection-commands-unit-actions';
import type { PlayerActionControllerDeps } from '@/app/controllers/player-action-shared';
import type { SelectionCommonDeps, SelectionCore } from '@/app/controllers/selection-shared';
import { hexKey } from '@/systems/hex-utils';
import { PILLAGE_BLOCKER_MESSAGES } from '@/systems/pillage-system';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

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
  fixtureValue(state.civilizations.player).units = [...fixtureValue(state.civilizations.player).units, unit.id];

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
    fixtureValue(state.units['u-pillager']).hasActed = true;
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
    ownedDiplomacy(fixtureValue(state.civilizations.player)).vassalage.overlord = aiId;

    const { session, commands, showNotification } = setupPillageController(state);
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    commands.onPillage!('u-pillager');

    const after = session.getState();
    expect(fixtureValue(after.civilizations.player).diplomacy.atWarWith).not.toContain(minorCivId);
    expect(after.map.tiles[tileKey]!.improvement).toBe('farm');
    expect(after.units['u-pillager']!.hasActed).toBe(false);
    expect(showNotification).toHaveBeenCalledWith(PILLAGE_BLOCKER_MESSAGES['not-at-war'], 'warning');
  });
});
