import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { City, GameState } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { getOccupiedCityMood, getOccupiedCityYieldMultiplier } from '@/domain/cities/occupation.queries';
import { tickOccupiedCities } from '@/domain/cities/occupation.turn';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function makeOccupiedCityState(turnsRemaining: number): GameState {
  const state = createNewGame(undefined, 'occupied-city', 'small');
  const city: City = {
    ...foundCity('player', { q: 1, r: 0 }, state.map, mkC()),
    id: 'athens',
    name: 'Athens',
    owner: 'player',
    position: { q: 1, r: 0 },
    population: 4,
    occupation: { originalOwnerId: 'ai-1', turnsRemaining },
  };
  state.cities[city.id] = city;
  owned(state.civilizations, 'player').cities = [city.id];
  return state;
}

describe('city-occupation-system', () => {
  it('reports very unhappy mood while six or more occupation turns remain', () => {
    const state = makeOccupiedCityState(8);

    expect(getOccupiedCityMood(fixtureValue(state.cities.athens))).toBe(2);
  });

  it('reports unhappy mood during the final five occupation turns', () => {
    const state = makeOccupiedCityState(5);

    expect(getOccupiedCityMood(fixtureValue(state.cities.athens))).toBe(1);
  });

  it('uses the stronger penalty while a city has 6 or more occupation turns remaining', () => {
    const state = makeOccupiedCityState(8);

    expect(getOccupiedCityYieldMultiplier(fixtureValue(state.cities.athens))).toBe(0.5);
  });

  it('drops to the lighter penalty for the last five occupation turns', () => {
    const state = makeOccupiedCityState(5);

    expect(getOccupiedCityYieldMultiplier(fixtureValue(state.cities.athens))).toBe(0.75);
  });

  it('decrements occupation each turn and clears it when integration completes', () => {
    let state = makeOccupiedCityState(2);

    state = tickOccupiedCities(state);
    expect(fixtureValue(state.cities.athens).occupation?.turnsRemaining).toBe(1);

    state = tickOccupiedCities(state);
    expect(fixtureValue(state.cities.athens).occupation).toBeUndefined();
  });

  it('decays occupied-city mood over ten turns and then clears occupation', () => {
    const state = makeOccupiedCityState(10);

    let afterFive = state;
    for (let i = 0; i < 5; i++) {
      afterFive = tickOccupiedCities(afterFive);
    }

    let afterTen = state;
    for (let i = 0; i < 10; i++) {
      afterTen = tickOccupiedCities(afterTen);
    }

    expect(getOccupiedCityMood(fixtureValue(afterFive.cities.athens))).toBe(1);
    expect(fixtureValue(afterTen.cities.athens).occupation).toBeUndefined();
  });

  it('treats non-finite occupation turnsRemaining as cleared instead of persisting forever', () => {
    const infState = makeOccupiedCityState(Number.POSITIVE_INFINITY);
    expect(getOccupiedCityMood(fixtureValue(infState.cities.athens))).toBe(0);
    expect(fixtureValue(tickOccupiedCities(infState).cities.athens).occupation).toBeUndefined();

    const nanState = makeOccupiedCityState(Number.NaN);
    expect(getOccupiedCityMood(fixtureValue(nanState.cities.athens))).toBe(0);
    expect(fixtureValue(tickOccupiedCities(nanState).cities.athens).occupation).toBeUndefined();
  });
});
