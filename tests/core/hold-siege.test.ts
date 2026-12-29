import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { applyHoldSiegeOrder } from '@/engine/turn/turn-manager';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function siegeState(overrides: { cityBuildings?: string[]; attackerPos?: { q: number; r: number } } = {}): WorkingState {
  const state = createNewGame(undefined, 'hold-siege', 'small');
  state.currentPlayer = 'player';
  state.turn = 20;
  for (const key of ['0,0', '1,0', '2,0', '3,0', '4,0', '5,0']) {
    owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), terrain: 'plains' };
  }
  state.units = {
    gun: {
      ...createUnit('catapult', 'player', overrides.attackerPos ?? { q: 1, r: 0 }, mkC()),
      id: 'gun',
      movementPointsLeft: 2,
      automation: { mode: 'hold-siege', cityId: 'target', startedTurn: 20 },
    },
  };
  owned(state.civilizations, 'player').units = ['gun'];
  owned(owned(state.civilizations, 'player'), 'visibility').tiles = {
    '0,0': 'visible', '1,0': 'visible', '2,0': 'visible', '3,0': 'visible', '4,0': 'visible', '5,0': 'visible',
  };
  ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];

  state.cities = {};
  const city = {
    ...foundCity('ai-1', { q: 2, r: 0 }, state.map, state.idCounters),
    id: 'target', owner: 'ai-1', hp: 90,
    buildings: overrides.cityBuildings ?? [],
  };
  state.cities = { target: city };
  owned(state.civilizations, 'ai-1').cities = ['target'];
  return state;
}

describe('#974 Hold Siege', () => {
  it('bombards the city automatically each turn without the player clicking', () => {
    const state = siegeState();
    const bus = new EventBus();
    const bombarded = vi.fn();
    bus.on('city:bombarded', bombarded);

    const result = applyHoldSiegeOrder(state, 'gun', 'target', bus);

    expect(fixtureValue(result.cities.target).hp).toBeLessThan(90);
    expect(bombarded).toHaveBeenCalledTimes(1);
    expect(fixtureValue(result.units.gun).automation).toEqual({ mode: 'hold-siege', cityId: 'target', startedTurn: 20 });
  });

  it('re-checks legality through the same resolver a manual tap uses', () => {
    // Out of range (distance 3 vs a Catapult's range 2): a standing order must never do
    // what a manual click could not.
    const state = siegeState({ attackerPos: { q: 5, r: 0 } });
    const bus = new EventBus();
    const ended = vi.fn();
    bus.on('unit:hold-siege-ended', ended);

    const result = applyHoldSiegeOrder(state, 'gun', 'target', bus);

    expect(fixtureValue(result.units.gun).automation).toBeUndefined();
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ unitId: 'gun', reason: 'Move closer to attack this city.' }));
  });

  it('stops, with a reason, when the city becomes yours', () => {
    const state = siegeState();
    state.cities.target = { ...fixtureValue(state.cities.target), owner: 'player' };
    const bus = new EventBus();
    const ended = vi.fn();
    bus.on('unit:hold-siege-ended', ended);

    const result = applyHoldSiegeOrder(state, 'gun', 'target', bus);

    expect(fixtureValue(result.units.gun).automation).toBeUndefined();
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining('yours') }));
  });

  it('stops when the city no longer exists', () => {
    const state = siegeState();
    delete (state.cities as Record<string, unknown>).target;
    const bus = new EventBus();
    const ended = vi.fn();
    bus.on('unit:hold-siege-ended', ended);

    const result = applyHoldSiegeOrder(state, 'gun', 'target', bus);

    expect(fixtureValue(result.units.gun).automation).toBeUndefined();
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ reason: 'The city is gone.' }));
  });

  it('stops when the per-turn cap is already spent, naming the cause', () => {
    const state = siegeState();
    state.cities.target = { ...fixtureValue(state.cities.target), bombardment: { turn: 20, hpLostThisTurn: 999 } };
    const bus = new EventBus();
    const ended = vi.fn();
    bus.on('unit:hold-siege-ended', ended);

    const result = applyHoldSiegeOrder(state, 'gun', 'target', bus);

    expect(fixtureValue(result.units.gun).automation).toBeUndefined();
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'This city has taken all the bombardment it can this turn.',
    }));
  });

  // A standing order must not quietly grind a unit to death while the player looks elsewhere.
  it('stops the moment the unit takes return fire', () => {
    const state = siegeState({ cityBuildings: ['walls'], attackerPos: { q: 1, r: 0 } });
    const bus = new EventBus();
    const ended = vi.fn();
    bus.on('unit:hold-siege-ended', ended);

    const result = applyHoldSiegeOrder(state, 'gun', 'target', bus);

    expect(result.units.gun?.automation).toBeUndefined();
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining('under fire') }));
  });

  it('stops when a warship takes Coastal Battery fire from beyond wall counter-fire range', () => {
    const state = siegeState({ cityBuildings: ['coastal_battery'], attackerPos: { q: 0, r: 0 } });
    state.units.gun = {
      ...createUnit('missile_cruiser', 'player', { q: 0, r: 0 }, mkC()),
      id: 'gun',
      movementPointsLeft: 4,
      automation: { mode: 'hold-siege', cityId: 'target', startedTurn: 20 },
    };
    const bus = new EventBus();
    const ended = vi.fn();
    bus.on('unit:hold-siege-ended', ended);

    const result = applyHoldSiegeOrder(state, 'gun', 'target', bus);

    expect(fixtureValue(result.units.gun).health).toBeLessThan(100);
    expect(result.units.gun?.automation).toBeUndefined();
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining('under fire') }));
  });
});
