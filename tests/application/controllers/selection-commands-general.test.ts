// @vitest-environment jsdom
import type { WorkingState } from '@/core/working-state';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState, Unit } from '@/core/types';
import { createGameSession } from '@/application/game-session';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createGeneralCommands } from '@/application/controllers/selection-commands-general';
import type { SelectionCommonDeps, SelectionCore } from '@/application/controllers/selection-shared';
import type { GeneralAbilityMoment } from '@/systems/great-general-ability-presentation';
import { panelViews } from '@/adapters/ui/panel-views';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

// #889: a player-issued command is announced on the bus once, after the state is committed, and only when it did something.

function unit(id: string, overrides: Partial<Unit> = {}): Unit {
  return {
    id, type: 'warrior', owner: 'player', position: { q: 1, r: 0 }, movementPointsLeft: 1, health: 40,
    experience: 0, hasMoved: false, hasActed: false, isResting: false, ...overrides,
  } as Unit;
}

function makeWorld(withNeighbour: boolean, generalOverrides: Partial<Unit> = {}): WorkingState {
  const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'cmd-general-1' });
  state.units['gen-1'] = unit('gen-1', { type: 'great_general', position: { q: 0, r: 0 }, health: 100, generalDefinitionId: 'gen_hannibal', ...generalOverrides });
  owned(state.civilizations, 'player').units = ['gen-1'];
  if (withNeighbour) {
    state.units['u1'] = unit('u1', { landSupply: { state: 'severe', hostileUnsupportedTurns: 6, suppliedTurnsSinceRecovery: 0 } } as Partial<Unit>);
    owned(state.civilizations, 'player').units.push('u1');
  }
  return state;
}

function setup(state: GameState) {
  const session = createGameSession(state);
  const bus = new EventBus();
  const moments: GeneralAbilityMoment[] = [];
  const publishedBeforeEvent: boolean[] = [];
  let published = false;
  session.subscribe(() => { published = true; });
  bus.on('general:command-used', ({ moment }) => { publishedBeforeEvent.push(published); moments.push(moment); });
  const uiLayer = document.createElement('div');
  document.body.appendChild(uiLayer);
  const selectUnit = vi.fn();
  const deps = {
    session, bus, uiLayer, panelViews,
    selection: { setPendingIntent: vi.fn() },
    showNotification: vi.fn(),
    advisorSystem: { resetMessage: vi.fn(), check: vi.fn() },
  } as unknown as SelectionCommonDeps;
  const core = { selectUnit, deselectUnit: vi.fn() } as unknown as SelectionCore;
  const commands = createGeneralCommands(deps, core, {} as never);
  return { session, commands, moments, publishedBeforeEvent, selectUnit, showNotification: deps.showNotification };
}

const confirm = (panelId: string) => {
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>(`#${panelId} button`)).find(b => b.textContent === 'Confirm');
  expect(button, `${panelId} Confirm`).toBeTruthy();
  button!.click();
};

describe('general command controller (#889)', () => {
  beforeEach(() => { document.body.textContent = ''; });

  it('rejects Rally confirmation after a seat change', () => {
    const { session, commands, moments } = setup(makeWorld(true));
    commands.onOpenRally!('gen-1');
    const next = { ...session.getState(), currentPlayer: 'ai-1' };
    session.commit(next);
    const committed = session.getState();
    confirm('rally-panel');
    expect(session.getState()).toBe(committed);
    expect(moments).toHaveLength(0);
  });

  it('Rally: confirming commits the state, then announces exactly one moment', () => {
    const { session, commands, moments, publishedBeforeEvent, selectUnit } = setup(makeWorld(true));
    commands.onOpenRally!('gen-1');
    confirm('rally-panel');

    expect(session.getState().units.u1!.rallyProtectedThisRound).toBe(true);
    expect(moments).toHaveLength(1);
    expect(moments[0]).toMatchObject({ kind: 'rally', civId: 'player', generalUnitId: 'gen-1', affectedCount: 1 });
    expect(publishedBeforeEvent).toEqual([true]); // the effect never precedes the state it describes
    expect(selectUnit).toHaveBeenCalledWith('gen-1');
  });

  it('Rally: cancelling announces nothing and spends nothing', () => {
    const { session, commands, moments } = setup(makeWorld(true));
    commands.onOpenRally!('gen-1');
    Array.from(document.querySelectorAll<HTMLButtonElement>('#rally-panel button')).find(b => b.textContent === 'Cancel')!.click();
    expect(moments).toHaveLength(0);
    expect(session.getState().units['gen-1']!.generalCommandChargesUsed).toBeUndefined();
  });

  it('Rally: a command that has no target changes nothing and is not announced', () => {
    const { session, commands, moments } = setup(makeWorld(false));
    const before = session.getState();
    commands.onOpenRally!('gen-1');
    // Confirm is disabled with no targets; even a forced call to the issue path must not announce.
    document.querySelector<HTMLButtonElement>('#rally-panel button')!.click();
    expect(moments).toHaveLength(0);
    expect(session.getState().units['gen-1']).toEqual(before.units['gen-1']);
  });

  it('Seize the Moment: announces the units that can act again', () => {
    const world = makeWorld(true);
    world.units['u1'] = { ...world.units['u1']!, hasActed: true, landSupply: undefined };
    const { commands, moments } = setup(world);
    commands.onOpenSeize!('gen-1');
    document.querySelector<HTMLInputElement>('#seize-the-moment-panel input[type="checkbox"]')!.click();
    confirm('seize-the-moment-panel');

    expect(moments).toHaveLength(1);
    expect(moments[0]).toMatchObject({ kind: 'seize', affectedCount: 1 });
    expect(moments[0]!.summary).toBe('Seize the Moment: 1 unit can act again.');
  });

  it('Seize the Moment: the live picker cannot select more units than the charge will activate', () => {
    const world = makeWorld(false);
    const positions = [{ q: 1, r: 0 }, { q: 0, r: 1 }, { q: -1, r: 0 }, { q: 0, r: -1 }, { q: 1, r: -1 }];
    const ids = positions.map((position, index) => {
      const id = `u${index + 1}`;
      world.units[id] = unit(id, { position, hasActed: true, hasMoved: true, movementPointsLeft: 0, landSupply: undefined });
      owned(world.civilizations, 'player').units.push(id);
      return id;
    });
    const { session, commands, moments } = setup(world);
    commands.onOpenSeize!('gen-1');

    const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('#seize-the-moment-panel input[type="checkbox"]'));
    expect(boxes).toHaveLength(5);
    for (const box of boxes.slice(0, 3)) {
      box.checked = true;
      box.dispatchEvent(new Event('change'));
    }
    // Hannibal's command capacity is 3: the other two must stop being selectable, so the
    // confirmed list is exactly what the executor activates (no silent trim).
    expect(boxes.slice(3).every(box => box.disabled)).toBe(true);
    expect(document.querySelector('#seize-the-moment-panel')!.textContent).toContain('3 of 3 selected');

    confirm('seize-the-moment-panel');
    expect(moments).toHaveLength(1);
    expect(moments[0]).toMatchObject({ kind: 'seize', affectedCount: 3 });
    // #1807: a grant is a typed marker write — count the granted units by the marker,
    // not by hasActed (which the grant no longer clears).
    expect(ids.filter(id => session.getState().units[id]!.seizeGrantedBy?.turn === session.getState().turn)).toHaveLength(3);
  });

  it('#1807 — a selection whose state went stale before Confirm is refused with a warning, not a silent no-op', () => {
    const world = makeWorld(false);
    const aiId = Object.keys(world.civilizations).find(id => id !== 'player')!;
    // u1 is spendable when the picker opens: an acted warrior with an enemy in range.
    world.units['u1'] = unit('u1', { hasActed: true, hasMoved: true, movementPointsLeft: 0, landSupply: undefined });
    world.units['enemy-1'] = unit('enemy-1', { owner: aiId, position: { q: 2, r: 0 } });
    ownedDiplomacy(owned(world.civilizations, 'player')).atWarWith = [aiId];
    ownedDiplomacy(owned(world.civilizations, aiId)).atWarWith = ['player'];
    owned(world.civilizations, aiId).units = ['enemy-1'];
    owned(world.civilizations, 'player').units.push('u1');
    const { session, commands, moments, showNotification } = setup(world);
    commands.onOpenSeize!('gen-1');

    const box = document.querySelector<HTMLInputElement>('#seize-the-moment-panel input[type="checkbox"]')!;
    expect(box.disabled).toBe(false);
    box.checked = true;
    box.dispatchEvent(new Event('change'));

    // The state moves under the open panel: some other flow loads u1 onto a transport,
    // where the grant can buy it nothing (cargo never walks, and nothing is in reach).
    const loaded = session.getState();
    session.commit({
      ...loaded,
      units: {
        ...loaded.units,
        'ship-1': unit('ship-1', { type: 'transport', position: { q: 1, r: 0 }, movementPointsLeft: 0, hasMoved: true, hasActed: true, cargoUnitIds: ['u1'] }),
        'u1': { ...loaded.units['u1']!, transportId: 'ship-1' },
      },
    });

    confirm('seize-the-moment-panel');

    // The issuance re-derived spendability at execution time and refused: no charge
    // spent, nothing announced, and the player is told why.
    expect(session.getState().units['gen-1']!.generalCommandChargesUsed).toBeUndefined();
    expect(moments).toHaveLength(0);
    expect(showNotification).toHaveBeenCalledWith('None of the selected units can act on the Moment.', 'warning');
  });

  describe('Breach the Walls (#939)', () => {
    /** A Siegemaster two hexes from a visible, hostile city of the rival, at war. */
    function makeSiegeWorld(): WorkingState {
      const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'cmd-breach-1' });
      const city = { ...foundCity('ai-1', { q: 8, r: 8 }, state.map, { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 }), id: 'fort', hp: 100 };
      state.cities = { ...state.cities, fort: city };
      owned(state.civilizations, 'ai-1').cities = ['fort'];
      state.units['gen-1'] = unit('gen-1', {
        type: 'great_general', position: { q: city.position.q + 2, r: city.position.r }, health: 100, generalDefinitionId: 'gen_mehmed',
      });
      owned(state.civilizations, 'player').units = ['gen-1'];
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[`${city.position.q},${city.position.r}`] = 'visible';
      return state;
    }

    it('confirming commits the opened walls, then announces exactly one breach moment', () => {
      const { session, commands, moments, publishedBeforeEvent, selectUnit } = setup(makeSiegeWorld());
      const cityId = 'fort';
      commands.onOpenBreach!('gen-1');
      expect(document.querySelectorAll('#breach-panel input[type="radio"]')).toHaveLength(1);
      document.querySelector<HTMLInputElement>('#breach-panel input[type="radio"]')!.click();
      confirm('breach-panel');

      expect(session.getState().cities[cityId]!.breach?.byCivId).toBe('player');
      expect(session.getState().units['gen-1']!.generalCommandChargesUsed).toBe(1);
      expect(moments).toHaveLength(1);
      expect(moments[0]).toMatchObject({ kind: 'breach', civId: 'player', generalUnitId: 'gen-1', affectedCount: 1 });
      expect(publishedBeforeEvent).toEqual([true]);
      expect(selectUnit).toHaveBeenCalledWith('gen-1');
    });

    it('cancelling announces nothing and spends nothing', () => {
      const { session, commands, moments } = setup(makeSiegeWorld());
      commands.onOpenBreach!('gen-1');
      Array.from(document.querySelectorAll<HTMLButtonElement>('#breach-panel button')).find(b => b.textContent === 'Cancel')!.click();
      expect(moments).toHaveLength(0);
      expect(session.getState().units['gen-1']!.generalCommandChargesUsed).toBeUndefined();
    });

    it('lists no city for a General without the specialty, and nothing can be confirmed', () => {
      const world = makeSiegeWorld();
      world.units['gen-1'] = { ...world.units['gen-1']!, generalDefinitionId: 'gen_hannibal' };
      const { session, commands, moments } = setup(world);
      commands.onOpenBreach!('gen-1');
      expect(document.querySelectorAll('#breach-panel input[type="radio"]')).toHaveLength(0);
      expect(moments).toHaveLength(0);
      expect(session.getState().units['gen-1']!.generalCommandChargesUsed).toBeUndefined();
    });
  });

  it('a final charge is announced as a Final Command', () => {
    const { commands, moments } = setup(makeWorld(true, { generalCommandChargesUsed: 2 }));
    commands.onOpenRally!('gen-1');
    confirm('rally-panel');
    expect(moments[0]!.isFinalCommand).toBe(true);
    expect(moments[0]!.summary).toContain('retires at the end of this turn');
  });

  it('rejects Rally confirmation when playthroughId changes or callback fires more than once', () => {
    const world = makeWorld(true);
    world.playthroughId = 'run-a';
    const captured: { onConfirm?: () => void; onCancel?: () => void } = {};
    const session = createGameSession(world);
    const bus = new EventBus();
    const moments: GeneralAbilityMoment[] = [];
    bus.on('general:command-used', ({ moment }) => moments.push(moment));
    const deps = {
      session,
      bus,
      uiLayer: document.createElement('div'),
      panelViews: {
        ...panelViews,
        generalCommands: {
          ...panelViews.generalCommands,
          rally: (_ui: HTMLElement, _preview: unknown, onConfirm: () => void, onCancel: () => void) => {
            captured.onConfirm = onConfirm;
            captured.onCancel = onCancel;
          },
        },
      },
      selection: { setPendingIntent: vi.fn() },
      showNotification: vi.fn(),
      advisorSystem: { resetMessage: vi.fn(), check: vi.fn() },
    } as unknown as SelectionCommonDeps;
    const core = { selectUnit: vi.fn(), deselectUnit: vi.fn() } as unknown as SelectionCore;
    const commands = createGeneralCommands(deps, core, {} as never);

    commands.onOpenRally!('gen-1');
    const swapped = { ...session.getState(), playthroughId: 'run-b' };
    session.commit(swapped);
    captured.onConfirm?.();
    expect(session.getState()).toBe(swapped);
    expect(moments).toHaveLength(0);

    // Cancel settles the modal so a subsequent late confirm cannot spend a charge
    session.commit(world);
    commands.onOpenRally!('gen-1');
    captured.onCancel?.();
    captured.onConfirm?.();
    expect(moments).toHaveLength(0);
    expect(session.getState().units['gen-1']!.generalCommandChargesUsed).toBeUndefined();
  });

  it('ignores non-owner or stale strategic launch callbacks after seat/playthrough change or duplicate confirm', () => {
    const world = makeWorld(false);
    world.playthroughId = 'run-launch-1';
    world.units['sub-1'] = unit('sub-1', { type: 'missile_submarine', owner: 'player', position: { q: 2, r: 0 } });
    world.units['enemy-sub'] = unit('enemy-sub', { type: 'missile_submarine', owner: 'ai-1', position: { q: 3, r: 0 } });
    const strategicLaunch = vi.fn();
    const setStrategicLaunchPreview = vi.fn();
    const session = createGameSession(world);
    const deps = {
      session,
      bus: new EventBus(),
      uiLayer: document.createElement('div'),
      renderLoop: { setStrategicLaunchPreview },
      panelViews: {
        ...panelViews,
        city: { ...panelViews.city, strategicLaunch },
      },
      selection: { setPendingIntent: vi.fn() },
      showNotification: vi.fn(),
      advisorSystem: { resetMessage: vi.fn(), check: vi.fn() },
    } as unknown as SelectionCommonDeps;
    const core = { selectUnit: vi.fn(), deselectUnit: vi.fn() } as unknown as SelectionCore;
    const commands = createGeneralCommands(deps, core, {} as never);

    // Non-owner submarine cannot open launch flow
    commands.onPrepareStrategicLaunch!('enemy-sub');
    expect(strategicLaunch).not.toHaveBeenCalled();

    commands.onPrepareStrategicLaunch!('sub-1');
    expect(strategicLaunch).toHaveBeenCalledTimes(1);
    const callbacks = strategicLaunch.mock.calls[0]![3] as {
      onSetPreview: (preview: unknown) => void;
      onConfirmLaunch: (targetCityId: string) => void;
      onClose: () => void;
    };

    // Stale playthrough blocks preview & confirm
    const swapped = { ...session.getState(), playthroughId: 'run-launch-2' };
    session.commit(swapped);
    callbacks.onSetPreview({ cityId: 'c1' });
    callbacks.onConfirmLaunch('c1');
    expect(setStrategicLaunchPreview).not.toHaveBeenCalled();
    expect(session.getState()).toBe(swapped);

    // Confirm settled the flow, so a second preview even back on the original run is ignored
    session.commit(world);
    callbacks.onSetPreview({ cityId: 'c1' });
    expect(setStrategicLaunchPreview).not.toHaveBeenCalled();
  });
});
