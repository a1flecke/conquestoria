import { workingStateOf } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { getCivilizationLiveness } from '@/domain/civs/civilization-liveness.queries';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { resetUnitTurn } from '@/domain/units/unit-reset.turn';
import { mapDistance } from '@/kernel/hex-utils';
import { processAIResettlement } from '@/engine/ai/ai-resettlement';

function citylessAiState() {
  const state = createNewGame(undefined, 'ai-resettlement', 'small');
  const civId = 'ai-1';
  for (const city of Object.values(state.cities)) {
    if (city.owner === civId) delete state.cities[city.id];
  }
  owned(state.civilizations, civId).cities = [];
  const settlers = Object.values(state.units).filter(unit => unit.owner === civId && unit.type === 'settler');
  const settler = settlers[0];
  if (!settler) throw new Error('fixture requires an AI settler');
  state.units = { [settler.id]: settler };
  owned(state.civilizations, civId).units = [];
  return { state, civId, settlerId: settler.id };
}

describe('processAIResettlement', () => {
  it('founds immediately for a cityless AI settler on a legal site even when its roster omits the settler', () => {
    const { state, civId, settlerId } = citylessAiState();

    const result = processAIResettlement(state, civId, new EventBus());

    expect(getCivilizationLiveness(result, civId)).toEqual({ living: true, reason: 'city' });
    expect(result.units[settlerId]).toBeUndefined();
    expect(Object.values(result.cities).some(city => city.owner === civId)).toBe(true);
  });

  it('does not spend a human cityless settler', () => {
    const state = createNewGame(undefined, 'human-resettlement', 'small');
    const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler');
    if (!settler) throw new Error('fixture requires a player settler');
    state.units = { [settler.id]: settler };
    owned(state.civilizations, 'player').units = [settler.id];

    const result = processAIResettlement(state, 'player', new EventBus());

    expect(result).toBe(state);
    expect(result.units[settler.id]).toBeDefined();
  });

  it('walks out of a 4-hex city exclusion zone instead of oscillating between illegal adjacent tiles (#1902)', () => {
    const { state, civId, settlerId } = citylessAiState();
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = 'grassland';
      tile.elevation = 'lowland';
      tile.owner = null;
    }
    const enemyCity = foundCity('player', { q: 10, r: 10 }, state.map, state.idCounters);
    state.cities = { [enemyCity.id]: enemyCity };
    owned(state.civilizations, 'player').cities = [enemyCity.id];
    owned(state.units, settlerId).position = { q: 11, r: 10 };
    // Reveal local ring around settler (within 3 hexes of enemyCity, so all visible tiles are < 4 away initially).
    owned(owned(state.civilizations, civId), 'visibility').tiles = {};
    for (const tile of Object.values(state.map.tiles)) {
      if (mapDistance(state.map, tile.coord, fixtureValue(state.units[settlerId]).position) <= 2) {
        owned(owned(state.civilizations, civId), 'visibility').tiles[`${tile.coord.q},${tile.coord.r}`] = 'visible';
      }
    }

    let current = workingStateOf(state);
    const initialDist = mapDistance(current.map, fixtureValue(current.units[settlerId]).position, enemyCity.position);
    current = workingStateOf(processAIResettlement(current, civId, new EventBus()));
    const afterStep1 = mapDistance(current.map, fixtureValue(current.units[settlerId]).position, enemyCity.position);
    expect(afterStep1).toBeGreaterThan(initialDist);

    // Second turn continues moving strictly farther away rather than stepping back.
    current.units[settlerId] = resetUnitTurn(fixtureValue(current.units[settlerId]));
    for (const tile of Object.values(current.map.tiles)) {
      if (mapDistance(current.map, tile.coord, current.units[settlerId].position) <= 2) {
        owned(owned(current.civilizations, civId), 'visibility').tiles[`${tile.coord.q},${tile.coord.r}`] = 'visible';
      }
    }
    current = workingStateOf(processAIResettlement(current, civId, new EventBus()));
    const afterStep2 = mapDistance(current.map, fixtureValue(current.units[settlerId]).position, enemyCity.position);
    expect(afterStep2).toBeGreaterThan(afterStep1);
  });

  it('acts with a second ready settler when settlers[0] has already acted (#1902)', () => {
    const { state, civId, settlerId } = citylessAiState();
    owned(state.units, settlerId).hasActed = true;
    owned(state.units, settlerId).movementPointsLeft = 0;
    const second = createUnit('settler', civId, { ...fixtureValue(state.units[settlerId]).position }, state.idCounters);
    second.id = 'zz-settler-2';
    state.units[second.id] = second;

    const result = processAIResettlement(state, civId, new EventBus());

    expect(getCivilizationLiveness(result, civId)).toEqual({ living: true, reason: 'city' });
    expect(result.units[second.id]).toBeUndefined();
  });

  it('skips eliminated civilizations and dead settlers during resettlement', () => {
    const { state, civId, settlerId } = citylessAiState();
    owned(state.civilizations, civId).isEliminated = true;
    expect(processAIResettlement(state, civId, new EventBus())).toBe(state);

    owned(state.civilizations, civId).isEliminated = false;
    owned(state.units, settlerId).health = 0;
    expect(processAIResettlement(state, civId, new EventBus())).toBe(state);
  });
});
