import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState, Spy } from '@/core/types';
import { releaseRecordsOfRemovedCity } from '@/systems/city-removal-records';
import { foundCity } from '@/systems/city-system';
import { createSpyFromUnit } from '@/systems/espionage-spy-lifecycle';
import { assertEspionageSpyIntegrity } from '@/systems/state-invariants/content-invariants';

function worldWithSpiesInCity(): { state: GameState; cityId: string } {
  const state = createNewGame({ civType: 'rome', seed: 'city-removal-spies', mapSize: 'small', opponentCount: 2, gameTitle: 't' });
  const anchor = state.units[fixtureValue(fixtureValue(state.civilizations['ai-1']).units[0])];
  const city = foundCity('ai-1', fixtureValue(anchor).position, state.map, state.idCounters);
  state.cities[city.id] = city;
  owned(state.civilizations, 'ai-1').cities.push(city.id);
  const plant = (owner: string, spyId: string, status: Spy['status']) => {
    const { state: esp, spy } = createSpyFromUnit(fixtureValue(state.espionage![owner]), spyId, owner, 'spy_scout', spyId);
    const targeted = { ...spy, targetCivId: 'ai-1', targetCityId: city.id, infiltrationCityId: city.id };
    const assigned: Spy = status === 'on_mission'
      ? { ...targeted, status, currentMission: { type: 'scout_area', turnsRemaining: 1, turnsTotal: 1, targetCivId: 'ai-1', targetCityId: city.id } }
      : { ...targeted, status };
    state.espionage![owner] = {
      ...esp,
      spies: { ...esp.spies, [spy.id]: assigned },
    };
  };
  plant('player', 'spy-stationed', 'stationed');
  plant('ai-2', 'spy-on-mission', 'on_mission');
  return { state, cityId: city.id };
}

/** What the caller does after releasing the records: the city leaves the map. */
function removeCity(state: GameState, cityId: string): GameState {
  const { [cityId]: _gone, ...cities } = state.cities;
  return { ...state, cities };
}

describe('releaseRecordsOfRemovedCity: spies (#1934)', () => {
  it('recalls every civ\'s spy working inside the city, so none targets a city that is gone', () => {
    const { state, cityId } = worldWithSpiesInCity();

    const next = removeCity(releaseRecordsOfRemovedCity(state, cityId), cityId);

    for (const [civId, spyId] of [['player', 'spy-stationed'], ['ai-2', 'spy-on-mission']] as const) {
      expect(fixtureValue(next.espionage![civId]).spies[spyId]).toMatchObject({
        status: 'idle', targetCivId: null, targetCityId: null, infiltrationCityId: null, currentMission: null, position: null,
      });
    }
    expect(() => assertEspionageSpyIntegrity(next)).not.toThrow();
  });

  it('leaves spies working in other cities alone', () => {
    const { state, cityId } = worldWithSpiesInCity();
    expect(releaseRecordsOfRemovedCity(state, 'another-city').espionage).toBe(state.espionage);
    expect(fixtureValue(fixtureValue(state.espionage!.player).spies['spy-stationed']).targetCityId).toBe(cityId);
  });
});
