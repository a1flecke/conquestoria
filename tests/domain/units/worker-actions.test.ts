import type { WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { City, GameState, HexTile, Unit } from '@/core/types';
import { recalculateTerritory } from '@/domain/cities/territory.commands';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { applyWorkerAction, getWorkerReplacementOffer } from '@/domain/units/worker-actions.commands';
import { clearCompletedWorkerTasksForImprovement } from '@/domain/units/worker-tasks.turn';
import { getWorkerChargesRemaining } from '@/domain/units/worker-charges.queries';
import { getAvailableWorkerActions } from '@/domain/resources/worker-actions.queries';
import { owned } from '../../helpers/owned-state';

function tile(overrides: Partial<HexTile>): Draft<HexTile> {
  return draftOf({
    coord: { q: 0, r: 0 },
    terrain: 'grassland',
    elevation: 'lowland',
    resource: null,
    improvement: 'none',
    owner: 'player',
    improvementTurnsLeft: 0,
    hasRiver: false,
    wonder: null,
    ...overrides,
  });
}

function city(overrides: Partial<City>): City {
  return {
    id: 'city-1',
    name: 'Capital',
    owner: 'player',
    position: { q: 0, r: 1 },
    population: 1,
    food: 0,
    foodNeeded: 20,
    buildings: [],
    productionQueue: ['worker'],
    productionProgress: 0,
    ownedTiles: [{ q: 0, r: 0 }],
    workedTiles: [],
    focus: 'balanced',
    maturity: 'outpost',
    unrestLevel: 0,
    unrestTurns: 0,
    spyUnrestBonus: 0,
    ...overrides,
  };
}

function worker(overrides: Partial<Unit>): Unit {
  return {
    id: 'worker-1',
    type: 'worker',
    owner: 'player',
    position: { q: 0, r: 0 },
    movementPointsLeft: 2,
    health: 100,
    experience: 0,
    hasMoved: false,
    hasActed: false,
    isResting: false,
    chargesRemaining: 2,
    ...overrides,
  };
}

function state(overrides: Partial<WorkingState> = {}): WorkingState {
  return {
    turn: 3,
    era: 1,
    gameId: 'test-game',
    currentPlayer: 'player',
    gameOver: false,
    winner: null,
    map: {
      width: 5,
      height: 5,
      wrapsHorizontally: false,
      rivers: [],
      tiles: {
        '0,0': tile({ coord: { q: 0, r: 0 } }),
      },
    },
    units: { 'worker-1': worker({}) },
    cities: { 'city-1': city({}) },
    civilizations: {
      player: {
        id: 'player',
        name: 'Player',
        color: '#4a90d9',
        isHuman: true,
        civType: 'generic',
        cities: ['city-1'],
        units: ['worker-1'],
        techState: { completed: [], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} as any },
        gold: 0,
        visibility: { tiles: {} },
        knownCivilizations: [],
        score: 0,
        diplomacy: createDiplomacyState(['player'], 'player'),
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'welcome', completedSteps: [] },
    settings: {
      mapSize: 'small',
      soundEnabled: true,
      musicEnabled: true,
      musicVolume: 0.5,
      sfxVolume: 0.7,
      tutorialEnabled: false,
      advisorsEnabled: {} as any,
      councilTalkLevel: 'normal',
    },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [] },
    legendaryWonderIntel: {},
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    pendingDiplomacyRequests: [],
    ...overrides,
  };
}

describe('worker action system', () => {
  it('starts a legal five-turn Fort through the canonical Worker mutation', () => {
    const start = state();
    owned(owned(start.civilizations, 'player'), 'techState').completed = ['fortresses'];
    const result = applyWorkerAction(start, 'worker-1', 'fort');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.map.tiles['0,0']).toMatchObject({ improvement: 'fort', improvementTurnsLeft: 5 });
  });

  it('rejects a Worker Fort adjacent to an existing Fort', () => {
    const start = state();
    owned(owned(start.civilizations, 'player'), 'techState').completed = ['fortresses'];
    owned(start, 'map').tiles['1,0'] = draftOf(tile({ coord: { q: 1, r: 0 }, improvement: 'fort' }));
    const result = applyWorkerAction(start, 'worker-1', 'fort');
    expect(result).toMatchObject({ ok: false, reason: 'invalid-action' });
  });

  it('replaces a normal improvement with a Fort only through the explicit replacement path', () => {
    const start = state();
    owned(owned(start.civilizations, 'player'), 'techState').completed = ['fortresses'];
    fixtureValue(owned(start, 'map').tiles['0,0']).improvement = 'farm';

    expect(applyWorkerAction(start, 'worker-1', 'fort').ok).toBe(false);
    const result = applyWorkerAction(start, 'worker-1', 'fort', { allowReplacement: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.map.tiles['0,0']).toMatchObject({ improvement: 'fort', improvementTurnsLeft: 5 });
  });
  it('treats legacy workers without chargesRemaining as two-charge workers', () => {
    expect(getWorkerChargesRemaining(worker({ chargesRemaining: undefined }))).toBe(2);
  });

  it('rejects a worker action after the worker has spent all movement', () => {
    const start = state({
      units: { 'worker-1': worker({ movementPointsLeft: 0, hasMoved: true, hasActed: false }) },
    });

    expect(applyWorkerAction(start, 'worker-1', 'farm')).toEqual({
      ok: false,
      state: start,
      reason: 'no-movement',
      events: [],
    });
  });

  it('builds lumber camp, keeps forest, and consumes one charge', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'forest' }));

    const result = applyWorkerAction(start, 'worker-1', 'lumber_camp');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.map.tiles['0,0']).toMatchObject({
      terrain: 'forest',
      improvement: 'lumber_camp',
      improvementTurnsLeft: 5,
    });
    expect(result.state.units['worker-1']?.chargesRemaining).toBe(1);
    expect(result.events).toContainEqual({
      type: 'improvement:started',
      payload: { unitId: 'worker-1', coord: { q: 0, r: 0 }, type: 'lumber_camp' },
    });
  });

  it('builds watermill only on river land and consumes one charge', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'plains', hasRiver: true }));

    const result = applyWorkerAction(start, 'worker-1', 'watermill');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.map.tiles['0,0']).toMatchObject({
      terrain: 'plains',
      improvement: 'watermill',
      improvementTurnsLeft: 5,
    });
    expect(result.state.units['worker-1']?.chargesRemaining).toBe(1);
  });

  it('records an active worker task when an improvement starts', () => {
    const start = state();

    const result = applyWorkerAction(start, 'worker-1', 'farm');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.units['worker-1']?.workerTask).toEqual({
      action: 'farm',
      coord: { q: 0, r: 0 },
    });
  });

  it('clears the active worker task when its improvement completes', () => {
    const start = state();
    start.units['worker-1'] = worker({
      position: { q: 0, r: 0 },
      workerTask: { action: 'farm', coord: { q: 0, r: 0 } },
    });
    fixtureValue(owned(start, 'map').tiles['0,0']).improvement = 'farm';
    fixtureValue(owned(start, 'map').tiles['0,0']).improvementTurnsLeft = 0;

    const result = clearCompletedWorkerTasksForImprovement(start, { q: 0, r: 0 });

    expect(fixtureValue(result.units['worker-1']).workerTask).toBeUndefined();
  });

  it('keeps a worker busy while the assigned improvement still has turns left', () => {
    const start = state();
    start.units['worker-1'] = worker({
      position: { q: 0, r: 0 },
      workerTask: { action: 'farm', coord: { q: 0, r: 0 } },
    });
    fixtureValue(owned(start, 'map').tiles['0,0']).improvement = 'farm';
    fixtureValue(owned(start, 'map').tiles['0,0']).improvementTurnsLeft = 2;

    const result = clearCompletedWorkerTasksForImprovement(start, { q: 0, r: 0 });

    expect(fixtureValue(result.units['worker-1']).workerTask).toEqual({ action: 'farm', coord: { q: 0, r: 0 } });
  });

  it('cancels in-progress improvement and clears worker task when territory flips', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'plains', owner: 'player', improvement: 'farm', improvementTurnsLeft: 3 }));
    start.units['worker-1'] = worker({ workerTask: { action: 'farm', coord: { q: 0, r: 0 } } });
    start.civilizations['ai-1'] = {
      ...fixtureValue(start.civilizations.player),
      id: 'ai-1',
      name: 'AI',
      isHuman: false,
      cities: [],
      units: [],
      diplomacy: createDiplomacyState(['player', 'ai-1'], 'ai-1'),
    };
    start.cities['enemy-city'] = city({ id: 'enemy-city', owner: 'ai-1', position: { q: 1, r: 0 }, population: 8, maturity: 'town', ownedTiles: [] });
    owned(start.civilizations, 'ai-1').cities.push('enemy-city');

    const result = recalculateTerritory(start, { reason: 'turn', preserveCurrentHolderOnTie: true });

    expect(result.state.map.tiles['0,0']).toMatchObject({ owner: 'ai-1', improvement: 'none', improvementTurnsLeft: 0 });
    expect(fixtureValue(result.state.units['worker-1']).workerTask).toBeUndefined();
  });

  it('converts forest farm to plains and grants production to nearest owned city', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'forest' }));
    start.cities['city-2'] = city({
      id: 'city-2',
      name: 'Far City',
      position: { q: 4, r: 4 },
      ownedTiles: [{ q: 0, r: 0 }],
      productionProgress: 0,
    });
    owned(start.civilizations, 'player').cities = ['city-1', 'city-2'];

    const result = applyWorkerAction(start, 'worker-1', 'farm');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.map.tiles['0,0']).toMatchObject({
      terrain: 'plains',
      improvement: 'farm',
      improvementTurnsLeft: 4,
    });
    expect(fixtureValue(result.state.cities['city-1']).productionProgress).toBe(20);
    expect(fixtureValue(result.state.cities['city-2']).productionProgress).toBe(0);
  });

  it('does not grant forest production burst when farming grassland', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'grassland' }));

    const result = applyWorkerAction(start, 'worker-1', 'farm');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fixtureValue(result.state.map.tiles['0,0']).terrain).toBe('grassland');
    expect(fixtureValue(result.state.cities['city-1']).productionProgress).toBe(0);
  });

  it('rejects worker actions on unowned tiles', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'forest', owner: null }));

    const result = applyWorkerAction(start, 'worker-1', 'lumber_camp');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('outside-territory');
    expect(result.state.map.tiles['0,0']).toMatchObject({ terrain: 'forest', improvement: 'none' });
  });

  it('rejects worker actions on enemy-owned tiles', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'forest', owner: 'enemy' }));

    const result = applyWorkerAction(start, 'worker-1', 'farm');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('outside-territory');
    expect(fixtureValue(result.state.cities['city-1']).productionProgress).toBe(0);
  });

  it('returns outside-territory for valid terrain outside worker territory', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'forest', owner: 'enemy' }));

    const result = applyWorkerAction(start, 'worker-1', 'farm');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('outside-territory');
  });

  it('rejects worker improvements on a city-center tile even when the terrain is otherwise valid', () => {
    const start = state();
    start.cities['city-1'] = city({ position: { q: 0, r: 0 }, ownedTiles: [{ q: 0, r: 0 }] });
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'plains', owner: 'player' }));
    start.units['worker-1'] = worker({ position: { q: 0, r: 0 } });

    const result = applyWorkerAction(start, 'worker-1', 'farm');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid-action');
    expect(result.state.map.tiles['0,0']).toMatchObject({ improvement: 'none', improvementTurnsLeft: 0 });
    expect(result.state.units['worker-1']).toEqual(start.units['worker-1']);
  });

  it('still allows worker improvements on owned non-city tiles', () => {
    const start = state();
    start.cities['city-1'] = city({ position: { q: 0, r: 1 }, ownedTiles: [{ q: 0, r: 0 }, { q: 0, r: 1 }] });
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'plains', owner: 'player' }));
    start.units['worker-1'] = worker({ position: { q: 0, r: 0 } });

    const result = applyWorkerAction(start, 'worker-1', 'farm');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.map.tiles['0,0']).toMatchObject({ improvement: 'farm', improvementTurnsLeft: 4 });
  });

  it('drains swamp to grassland without placing an improvement when the worker survives', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'swamp' }));

    const result = applyWorkerAction(start, 'worker-1', 'drain_swamp', { rng: () => 0.95 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.map.tiles['0,0']).toMatchObject({
      terrain: 'grassland',
      improvement: 'none',
      improvementTurnsLeft: 0,
    });
    expect(result.state.units['worker-1']?.chargesRemaining).toBe(1);
  });

  it('drains swamp and removes the worker on a dangerous roll', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'swamp' }));

    const result = applyWorkerAction(start, 'worker-1', 'drain_swamp', { rng: () => 0.05 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fixtureValue(result.state.map.tiles['0,0']).terrain).toBe('grassland');
    expect(result.state.units['worker-1']).toBeUndefined();
    expect(fixtureValue(result.state.civilizations.player).units).not.toContain('worker-1');
    expect(result.workerLost).toBe(true);
  });

  it('restore_land clears devastation instantly without touching terrain/improvement, no worker-loss risk', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'hills', improvement: 'mine', improvementOwner: 'player', devastatedUntilTurn: 50 }));

    const result = applyWorkerAction(start, 'worker-1', 'restore_land');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.map.tiles['0,0']).toMatchObject({
      terrain: 'hills',
      improvement: 'mine',
      improvementOwner: 'player',
      devastatedUntilTurn: undefined,
    });
    expect(result.state.units['worker-1']?.chargesRemaining).toBe(1);
    expect(result.workerLost).toBe(false);
  });

  it('rejects restore_land on a non-devastated tile', () => {
    const start = state();
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'hills' }));

    const result = applyWorkerAction(start, 'worker-1', 'restore_land');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid-action');
  });

  it('rejects actions from an embarked worker aboard a transport', () => {
    const start = state();
    start.units['worker-1'] = worker({ transportId: 'ship-1' });
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'hills', devastatedUntilTurn: 50 }));

    const result = applyWorkerAction(start, 'worker-1', 'restore_land');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid-action');
    expect(fixtureValue(result.state.map.tiles['0,0']).devastatedUntilTurn).toBe(50);
  });

  it('getAvailableWorkerActions surfaces restore_land only on a devastated tile', () => {
    const devastated = tile({ terrain: 'hills', devastatedUntilTurn: 50 });
    expect(getAvailableWorkerActions(devastated, [], 'player', { currentTurn: 40 })).toContain('restore_land');
    expect(getAvailableWorkerActions(tile({ terrain: 'hills' }), [], 'player', { currentTurn: 40 })).not.toContain('restore_land');
  });

  it('removes a worker after spending its final charge', () => {
    const start = state();
    start.units['worker-1'] = worker({ chargesRemaining: 1 });
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'forest' }));

    const result = applyWorkerAction(start, 'worker-1', 'lumber_camp');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.units['worker-1']).toBeUndefined();
    expect(fixtureValue(result.state.civilizations.player).units).not.toContain('worker-1');
    expect(result.workerConsumed).toBe(true);
  });

  it('rejects actions from workers with no charges left', () => {
    const start = state();
    start.units['worker-1'] = worker({ chargesRemaining: 0 });
    owned(start, 'map').tiles['0,0'] = draftOf(tile({ terrain: 'forest' }));

    const result = applyWorkerAction(start, 'worker-1', 'lumber_camp');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('no-charges');
    expect(result.state.map.tiles['0,0']).toMatchObject({ terrain: 'forest', improvement: 'none' });
    expect(result.state.units['worker-1']).toEqual(start.units['worker-1']);
  });

  it('rejects repeat-click mutation after the worker has already been removed', () => {
    const start = state({
      units: {},
      civilizations: {
        ...state().civilizations,
        player: { ...fixtureValue(state().civilizations.player), units: [] },
      },
    });

    const result = applyWorkerAction(start, 'worker-1', 'farm');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing-unit');
  });

  it('sets improvementOwner on the tile when a worker starts a buildable improvement', () => {
    const s = state({
      map: {
        width: 5,
        height: 5,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '0,0': tile({ coord: { q: 0, r: 0 }, terrain: 'hills', resource: 'iron', owner: 'player' }),
        },
      },
    });
    const result = applyWorkerAction(s, 'worker-1', 'mine');
    expect(result.ok).toBe(true);
    expect(fixtureValue(result.state.map.tiles['0,0']).improvementOwner).toBe('player');
  });

  it('builds a mine on an owned empty hill without requiring a visible resource', () => {
    const s = state({
      map: {
        width: 5,
        height: 5,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '0,0': tile({ coord: { q: 0, r: 0 }, terrain: 'hills', resource: null, owner: 'player' }),
        },
      },
    });

    expect(getAvailableWorkerActions(s.map.tiles['0,0'], [], 'player')).toContain('mine');

    const result = applyWorkerAction(s, 'worker-1', 'mine');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.map.tiles['0,0']).toMatchObject({
      improvement: 'mine',
      improvementTurnsLeft: 5,
    });
  });

  it('does not expose resource-only worker actions for hidden resources', () => {
    const hiddenSilk = tile({
      coord: { q: 0, r: 0 },
      terrain: 'grassland',
      resource: 'silk',
      owner: 'player',
    });

    expect(getAvailableWorkerActions(hiddenSilk, [], 'player')).not.toContain('plantation');
    expect(getAvailableWorkerActions(hiddenSilk, ['irrigation'], 'player')).toContain('plantation');
  });

  it('does not set improvementOwner when the worker drains a swamp (not a buildable improvement)', () => {
    const s = state({
      map: {
        width: 5,
        height: 5,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '0,0': tile({ coord: { q: 0, r: 0 }, terrain: 'swamp', owner: 'player' }),
        },
      },
    });
    const result = applyWorkerAction(s, 'worker-1', 'drain_swamp');
    expect(fixtureValue(result.state.map.tiles['0,0']).improvementOwner).toBeUndefined();
  });
});

describe('applyWorkerAction with allowReplacement', () => {
  it('confirms the offered improvement and rechecks the worker before spending a charge', () => {
    type Confirmation = Extract<ReturnType<typeof getWorkerReplacementOffer>, { ok: true }>['confirm'];
    expectTypeOf<[GameState, string]>().not.toExtend<Parameters<Confirmation>>();

    const s = state();
    owned(s, 'map').tiles['0,0'] = tile({ improvement: 'farm', hasRiver: true });
    const offer = getWorkerReplacementOffer(s, 'worker-1', 'watermill');
    if (!offer.ok) throw new Error(offer.reason);
    expect(offer.existingImprovement).toBe('farm');

    const worker = owned(s.units, 'worker-1');
    worker.hasActed = true;
    const denied = offer.confirm(s);
    expect(denied).toMatchObject({ ok: false, reason: 'already-acted', events: [] });
    expect(denied.state).toBe(s);

    worker.hasActed = false;
    const confirmed = offer.confirm(s);
    expect(confirmed.ok).toBe(true);
    expect(confirmed.state.map.tiles['0,0']?.improvement).toBe('watermill');
    expect(confirmed.state.units['worker-1']?.chargesRemaining).toBe(1);
    expect(confirmed.events).toEqual([{
      type: 'improvement:started',
      payload: { unitId: 'worker-1', coord: { q: 0, r: 0 }, type: 'watermill' },
    }]);
  });

  it('allows replacing an existing improvement with a different type when allowReplacement: true', () => {
    const s = state({
      map: {
        width: 5,
        height: 5,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '0,0': tile({ coord: { q: 0, r: 0 }, terrain: 'grassland', improvement: 'farm', improvementTurnsLeft: 0, owner: 'player', hasRiver: true }),
        },
      },
    });
    const result = applyWorkerAction(s, 'worker-1', 'watermill', { allowReplacement: true });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(fixtureValue(result.state.map.tiles['0,0']).improvementTurnsLeft).toBeGreaterThan(0);
    }
  });

  it('rejects replacing an improvement with the same type even when allowReplacement: true', () => {
    const s = state({
      map: {
        width: 5,
        height: 5,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '0,0': tile({ coord: { q: 0, r: 0 }, terrain: 'grassland', improvement: 'farm', improvementTurnsLeft: 0, owner: 'player' }),
        },
      },
    });
    const result = applyWorkerAction(s, 'worker-1', 'farm', { allowReplacement: true });
    expect(result.ok).toBe(false);
  });

  it('rejects an already-improved tile without allowReplacement', () => {
    const s = state({
      map: {
        width: 5,
        height: 5,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '0,0': tile({ coord: { q: 0, r: 0 }, terrain: 'grassland', improvement: 'farm', improvementTurnsLeft: 0, owner: 'player' }),
        },
      },
    });
    const result = applyWorkerAction(s, 'worker-1', 'farm');
    expect(result.ok).toBe(false);
  });

  it('rejects worker actions when the owning civilization is eliminated', () => {
    const s = state();
    owned(s.civilizations, 'player').isEliminated = true;
    const result = applyWorkerAction(s, 'worker-1', 'farm');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing-unit');
    expect(result.state).toBe(s);
  });

  it('rejects worker actions when the worker is dead or air-based', () => {
    const deadState = state();
    owned(deadState.units, 'worker-1').health = 0;
    const deadResult = applyWorkerAction(deadState, 'worker-1', 'farm');
    expect(deadResult.ok).toBe(false);
    if (!deadResult.ok) {
      expect(deadResult.reason).toBe('missing-unit');
      expect(deadResult.state).toBe(deadState);
    }

    const basedState = state();
    owned(basedState.units, 'worker-1').airBase = { kind: 'city', cityId: 'c1' };
    const basedResult = applyWorkerAction(basedState, 'worker-1', 'farm');
    expect(basedResult.ok).toBe(false);
    if (!basedResult.ok) {
      expect(basedResult.reason).toBe('invalid-action');
      expect(basedResult.state).toBe(basedState);
    }
  });

  it('normalizes non-finite, negative, and fractional chargesRemaining in getWorkerChargesRemaining', () => {
    expect(getWorkerChargesRemaining(worker({ chargesRemaining: Number.NaN }))).toBe(2);
    expect(getWorkerChargesRemaining(worker({ chargesRemaining: -3 }))).toBe(0);
    expect(getWorkerChargesRemaining(worker({ chargesRemaining: 1.9 }))).toBe(1);

    const nanMoveState = state();
    owned(nanMoveState.units, 'worker-1').movementPointsLeft = Number.NaN;
    const nanMoveResult = applyWorkerAction(nanMoveState, 'worker-1', 'farm');
    expect(nanMoveResult.ok).toBe(false);
    if (!nanMoveResult.ok) {
      expect(nanMoveResult.reason).toBe('no-movement');
      expect(nanMoveResult.state).toBe(nanMoveState);
    }

    const nanHealthState = state();
    owned(nanHealthState.units, 'worker-1').health = Number.NaN;
    const nanHealthResult = applyWorkerAction(nanHealthState, 'worker-1', 'farm');
    expect(nanHealthResult.ok).toBe(false);
    if (!nanHealthResult.ok) {
      expect(nanHealthResult.reason).toBe('missing-unit');
      expect(nanHealthResult.state).toBe(nanHealthState);
    }

    const nanProdState = state();
    const workerPos = fixtureValue(nanProdState.units['worker-1']).position;
    const workerTileKey = `${workerPos.q},${workerPos.r}`;
    owned(owned(nanProdState, 'map').tiles, workerTileKey).terrain = 'forest';
    const cityId = Object.keys(nanProdState.cities)[0]!;
    owned(nanProdState.cities, cityId).productionProgress = Number.NaN;
    owned(nanProdState.cities, cityId).productionQueue = ['warrior'];
    const chopResult = applyWorkerAction(nanProdState, 'worker-1', 'farm');
    expect(chopResult.ok).toBe(true);
    if (chopResult.ok) {
      expect(Number.isFinite(fixtureValue(chopResult.state.cities[cityId]).productionProgress)).toBe(true);
      expect(fixtureValue(chopResult.state.cities[cityId]).productionProgress).toBeGreaterThan(0);
    }
  });
});

