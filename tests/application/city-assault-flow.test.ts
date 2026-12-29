import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { createUnit } from '@/domain/units/unit-creation.commands';
import {
  beginPlayerCityAssaultChoice,
  finalizePlayerCityAssaultChoice,
  shouldPromptForPlayerCityCapture, describeFailedCityAssault } from '@/application/city-assault-flow';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function makePlayerAssaultState({ population }: { population: number }): WorkingState {
  const state = createNewGame(undefined, 'player-assault', 'small');
  state.currentPlayer = 'player';
  const attacker = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'warrior');
  if (!attacker) {
    throw new Error('missing player attacker');
  }

  state.units['unit-1'] = {
    ...attacker,
    id: 'unit-1',
    owner: 'player',
    position: { q: 0, r: 0 },
    movementPointsLeft: 2,
    hasMoved: false,
  };
  owned(state.civilizations, 'player').units = ['unit-1'];
  const survivalSettler = createUnit('settler', 'player', { q: 0, r: 1 }, state.idCounters);
  survivalSettler.id = 'player-survival-settler';
  survivalSettler.hasActed = true;
  survivalSettler.movementPointsLeft = 0;
  state.units[survivalSettler.id] = survivalSettler;
  owned(state.civilizations, 'player').units.push(survivalSettler.id);

  state.cities.athens = {
    ...foundCity('ai-1', { q: 1, r: 0 }, state.map, mkC()),
    id: 'athens',
    name: 'Athens',
    owner: 'ai-1',
    position: { q: 1, r: 0 },
    population,
    ownedTiles: [{ q: 1, r: 0 }],
  };
  owned(state.civilizations, 'ai-1').cities = ['athens'];
  ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];

  return state;
}

describe('city-assault-flow', () => {
  it('begins a pending player choice by moving onto a size-2 city and finalizes occupy in place', () => {
    const state = makePlayerAssaultState({ population: 1 });
    const bus = new EventBus();
    const moved = vi.fn();
    bus.on('unit:move', moved);

    const begun = beginPlayerCityAssaultChoice(
      state,
      'unit-1',
      'athens',
      bus,
    );
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    const result = finalizePlayerCityAssaultChoice(begun.state, begun.pending, 'occupy', begun.state.turn);

    expect(moved).toHaveBeenCalledOnce();
    expect(begun.pending.occupiedPopulation).toBe(1); // was toBe(2) with population: 4
    expect(fixtureValue(begun.state.units['unit-1']).position).toEqual({ q: 1, r: 0 });
    expect(fixtureValue(begun.state.units['unit-1']).movementPointsLeft).toBe(0);
    expect(fixtureValue(result.state.units['unit-1']).position).toEqual({ q: 1, r: 0 });
    expect(fixtureValue(result.state.units['unit-1']).movementPointsLeft).toBe(0);
    expect(fixtureValue(result.state.cities.athens).owner).toBe('player');
  });

  it('rejects a city assault when war has not been declared', () => {
    const state = makePlayerAssaultState({ population: 1 });
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = [];

    const result = beginPlayerCityAssaultChoice(
      state,
      'unit-1',
      'athens',
      new EventBus(),
    );

    expect(result).toMatchObject({ ok: false, reason: 'not-at-war' });
  });

  it('begins a pending player choice by moving onto a size-2 city and finalizes raze in place', () => {
    const state = makePlayerAssaultState({ population: 1 });

    const begun = beginPlayerCityAssaultChoice(state, 'unit-1', 'athens');
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    const result = finalizePlayerCityAssaultChoice(begun.state, begun.pending, 'raze', begun.state.turn);

    expect(fixtureValue(result.state.units['unit-1']).position).toEqual({ q: 1, r: 0 });
    expect(fixtureValue(result.state.units['unit-1']).movementPointsLeft).toBe(0);
    expect(result.state.cities.athens).toBeUndefined();
  });

  it('keeps population-1 player captures on the choice path so major cities can be occupied', () => {
    const state = makePlayerAssaultState({ population: 1 });

    expect(shouldPromptForPlayerCityCapture(fixtureValue(state.cities.athens))).toBe(true);

    const begun = beginPlayerCityAssaultChoice(state, 'unit-1', 'athens');
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    const result = finalizePlayerCityAssaultChoice(begun.state, begun.pending, 'occupy', begun.state.turn);

    expect(begun.pending.occupiedPopulation).toBe(1);
    expect(result.outcome).toBe('occupied');
    expect(result.state.cities.athens).toMatchObject({
      owner: 'player',
      population: 1,
    });
  });

  it('#887 MR1: records a city-captured career event for the General whose Last Stand hold is on the capturing unit', () => {
    const state = makePlayerAssaultState({ population: 1 });
    state.units['unit-1'] = {
      ...fixtureValue(state.units['unit-1']),
      lastStandHold: {
        formationId: 'f1', defenseBonusMultiplier: 1.15,
        expiresTurn: state.turn, generalDefinitionId: 'gen_sun_tzu',
      },
    };
    owned(state.civilizations, 'player').generalHistory = [
      { unitId: 'general-1', generalDefinitionId: 'gen_sun_tzu', spawnedTurn: 1, careerEvents: [] },
    ];

    const begun = beginPlayerCityAssaultChoice(state, 'unit-1', 'athens');
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    const result = finalizePlayerCityAssaultChoice(begun.state, begun.pending, 'occupy', begun.state.turn);

    expect(fixtureValue(fixtureValue(result.state.civilizations.player).generalHistory?.[0]).careerEvents).toContainEqual({
      type: 'city-captured', turn: state.turn, cityId: 'athens', cityName: 'Athens',
    });
  });

  it('#887 MR1: does not record a city-captured event when no General influenced the capturing unit', () => {
    const state = makePlayerAssaultState({ population: 1 });
    owned(state.civilizations, 'player').generalHistory = [
      { unitId: 'general-1', generalDefinitionId: 'gen_sun_tzu', spawnedTurn: 1, careerEvents: [] },
    ];

    const begun = beginPlayerCityAssaultChoice(state, 'unit-1', 'athens');
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    const result = finalizePlayerCityAssaultChoice(begun.state, begun.pending, 'occupy', begun.state.turn);

    expect(fixtureValue(fixtureValue(result.state.civilizations.player).generalHistory?.[0]).careerEvents).toEqual([]);
  });

  it('preserves territory flip events when finalizing an occupied city', () => {
    const state = makePlayerAssaultState({ population: 1 });
    const farmCoord = { q: 1, r: 0 };
    owned(state, 'map').tiles[hexKey(farmCoord)] = {
      ...draftOf(fixtureValue(state.map.tiles[hexKey(farmCoord)])),
      terrain: 'grassland',
      owner: 'ai-1',
      improvement: 'farm',
      improvementTurnsLeft: 0,
    };

    const begun = beginPlayerCityAssaultChoice(state, 'unit-1', 'athens');
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    const result = finalizePlayerCityAssaultChoice(begun.state, begun.pending, 'occupy', begun.state.turn);

    expect(result.territoryEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        previousOwner: 'ai-1',
        newOwner: 'player',
        improvement: 'farm',
      }),
    ]));
  });
});

describe('describeFailedCityAssault (#2341)', () => {
  it('says how much health a repelled unit lost', () => {
    expect(describeFailedCityAssault({ reason: 'repelled-by-city-defense', attackerHpLost: 27 }))
      .toBe("Your attack was repelled by the city's defenses! Your unit lost 27 HP.");
  });

  it('claims no loss when nothing was lost', () => {
    expect(describeFailedCityAssault({ reason: 'repelled-by-city-defense', attackerHpLost: 0 }))
      .toBe("Your attack was repelled by the city's defenses!");
    expect(describeFailedCityAssault({ reason: 'not-adjacent' })).toBe('The attack could not proceed.');
  });
});
